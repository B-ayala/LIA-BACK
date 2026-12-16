const { pool } = require('../config/database');
const { withTransaction } = require('../utils/transaction');
const { RESTORE, applySizeDelta } = require('../utils/variantStock');
const { noteStockChange } = require('../utils/catalogInvalidation');

/**
 * Acceso a datos de órdenes (tabla public.ventas) y stock (public.productos).
 * Los métodos que reciben `client` participan de una transacción abierta por el
 * caller; los demás manejan su propia conexión. Lo relativo a cobros de Mercado
 * Pago (saldar, conciliar, marcar para revisión) vive en models/OrderPayment.js.
 *
 * Los ids de venta son uuid y se comparan como tal (`$1::uuid`): el borde ya
 * rechazó los que no lo son, así que nunca llega un 22P02 desde acá.
 *
 * Orden de bloqueo (evita deadlocks entre reserva, pago, cancelación y sweep):
 * filas de `ventas` por `id` ascendente; filas de `productos` por `id` ascendente.
 */

// Espacio de claves del advisory lock de checkout (el segundo int4 es el hash del usuario).
const CHECKOUT_LOCK_NAMESPACE = 7301;

const byProductId = (a, b) => (Number(a.product_id) || 0) - (Number(b.product_id) || 0);

/** Columnas opcionales del INSERT de una venta: solo las que traen valor. */
const optionalInsertColumns = (row) => {
  const delivery = row.delivery || null;
  return [
    ['idempotency_key', row.idempotencyKey],
    ['delivery_phone', delivery && delivery.phone],
    ['delivery_locality', delivery && delivery.locality],
    ['delivery_address', delivery && delivery.address],
    ['delivery_notes', delivery && delivery.notes],
  ].filter(([, value]) => value);
};

class Order {
  /**
   * Compras de un usuario para "Mis compras", más recientes primero, paginadas: las pagadas
   * más las transferencias cuyo comprador avisó que ya envió el comprobante (`origin =
   * 'wa_confirmado'`), en el estado que tengan (pendiente de verificación, pagada, cancelada o
   * expirada) para que vea cuándo las resuelve el admin. El total viaja en la misma consulta
   * (`COUNT(*) OVER()`).
   * @param {'user'|'email'} owner  `user`: la cuenta que compró (lo que ve cada persona).
   *                                `email`: búsqueda del admin por email del comprador.
   * @returns {Promise<{rows: object[], total: number}>}
   */
  static async findPurchases(owner, value, limit, offset) {
    const ownerFilter = owner === 'user' ? 'user_id = $1::uuid' : 'LOWER(buyer_email) = LOWER($1)';
    const result = await pool.query(
      `SELECT id, user_id, buyer_name, buyer_email, product_id, product_name,
              product_image, quantity, unit_price, total_price, units_config,
              payment_method, payment_status, shipping_method, dispatch_status,
              mp_preference_id, origin, created_at, paid_at, dispatched_at, order_number::int AS order_number,
              COUNT(*) OVER()::int AS total_count
         FROM public.ventas
        WHERE ${ownerFilter}
          AND (payment_status = 'pagado'
               OR (payment_method = 'transfer' AND origin = 'wa_confirmado'))
        ORDER BY created_at DESC, id DESC
        LIMIT $2 OFFSET $3`,
      [value, limit, offset]
    );

    const rows = result.rows.map(({ total_count, ...order }) => order);
    return { rows, total: rows.length > 0 ? result.rows[0].total_count : 0 };
  }

  /** Lectura sin bloqueo (para decidir antes de abrir una transacción). */
  static async findById(id) {
    const result = await pool.query('SELECT * FROM public.ventas WHERE id = $1::uuid', [id]);
    return result.rows[0] || null;
  }

  /** Lectura sin bloqueo de varias ventas (ids inexistentes simplemente no vuelven). */
  static async findByIds(ids) {
    const result = await pool.query('SELECT * FROM public.ventas WHERE id = ANY($1::uuid[])', [ids]);
    return result.rows;
  }

  /** Ventas de una compra de MP (la `external_reference` que MP devuelve en la URL). */
  static async findByMpReference(reference) {
    const result = await pool.query('SELECT * FROM public.ventas WHERE mp_external_reference = $1', [reference]);
    return result.rows;
  }

  /** Bloquea la fila de la orden para actualizarla dentro de una transacción. */
  static async findByIdForUpdate(client, id) {
    const result = await client.query('SELECT * FROM public.ventas WHERE id = $1::uuid FOR UPDATE', [id]);
    return result.rows[0] || null;
  }

  /** Bloquea varias ventas en orden de `id` (orden de bloqueo común a todo el módulo). */
  static async findByIdsForUpdate(client, ids) {
    const result = await client.query(
      'SELECT * FROM public.ventas WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
      [ids]
    );
    return result.rows;
  }

  /**
   * Bloquea la fila del producto y devuelve lo necesario para venderlo: stock,
   * variantes, precio, nombre e imagen vigentes. Nombre, imagen y precio de la
   * venta salen de acá y NO del body. La imagen es la primera de `images` (jsonb)
   * o, si no hay, `image_url` (mismo criterio que el alta de productos).
   * @returns {Promise<object|null>} fila del producto, o null si no existe.
   */
  static async getProductForUpdate(client, productId) {
    const result = await client.query(
      `SELECT stock, variants, name, status,
              COALESCE(NULLIF(images->>0, ''), NULLIF(image_url, '')) AS image,
              price::float8 AS price, discount::float8 AS discount,
              original_price::float8 AS original_price, transfer_price::float8 AS transfer_price
         FROM public.productos
        WHERE id = $1
          FOR UPDATE`,
      [productId]
    );
    return result.rows[0] || null;
  }

  /**
   * Líneas y unidades de venta pendientes (stock reservado y sin pagar) de un usuario.
   * Acota cuánto stock puede retener una sola cuenta sin comprar.
   * @returns {Promise<{lines: number, units: number}>}
   */
  static async countPendingByUser(client, userId) {
    const result = await client.query(
      `SELECT COUNT(*)::int AS pending, COALESCE(SUM(quantity), 0)::int AS units
         FROM public.ventas WHERE user_id = $1::uuid AND payment_status = 'pendiente'`,
      [String(userId)]
    );
    const row = result.rows[0];
    return { lines: row.pending, units: Number(row.units) || 0 };
  }

  /**
   * Serializa los checkouts de UN usuario hasta el fin de la transacción (`pg_advisory_xact_lock`
   * con la forma de dos int4: namespace fijo + hash estable del id). Sin esto, N requests
   * paralelas leen el mismo contador de pendientes y lo sobrepasan (tope de reservas) o crean
   * el mismo intento dos veces (idempotencia). Se libera solo en COMMIT/ROLLBACK.
   */
  static async lockUserCheckout(client, userId) {
    await client.query('SELECT pg_advisory_xact_lock($1::int4, hashtext($2::text))', [CHECKOUT_LOCK_NAMESPACE, String(userId)]);
  }

  /**
   * Líneas de un intento de compra ya registrado con esa `Idempotency-Key` (columna
   * `ventas.idempotency_key` = `<key>:<huella>:<índice de línea>`, ver 2026-10-06_idempotency_key.sql).
   * Va por el prefijo `user_id` del índice único; `starts_with` evita que `_` de la key actúe de comodín.
   */
  static async findByIdempotencyKey(db, userId, key) {
    const result = await db.query(
      `SELECT id, payment_status, idempotency_key, order_number::int AS order_number,
              mp_external_reference
         FROM public.ventas
        WHERE user_id = $1::uuid AND starts_with(idempotency_key, $2)`,
      [String(userId), `${key}:`]
    );
    return result.rows;
  }

  /** Libera la key de intentos ya cerrados (cancelados/expirados) para que un reintento cree uno nuevo. */
  static async clearIdempotencyKey(client, ids) {
    if (ids.length === 0) return;
    await client.query('UPDATE public.ventas SET idempotency_key = NULL WHERE id = ANY($1::uuid[])', [ids]);
  }

  /** `true` si TODAS las ventas siguen `pendiente` (un intento recordado solo se reenvía mientras esté vivo). */
  static async areAllPending(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return false;
    const result = await pool.query('SELECT payment_status FROM public.ventas WHERE id = ANY($1::uuid[])', [ids]);
    return result.rows.length === ids.length && result.rows.every((row) => row.payment_status === 'pendiente');
  }

  /** Guarda el desglose de stock por talle (la fila del producto ya está bloqueada por el caller). */
  static async setVariants(client, productId, variants) {
    await client.query(
      'UPDATE public.productos SET variants = $2::jsonb, updated_at = NOW() WHERE id = $1',
      [productId, JSON.stringify(variants)]
    );
  }

  /**
   * Devuelve stock previamente descontado (cancelación / expiración de una orden),
   * tanto el total como el talle de cada unidad (`unitsConfig` de la venta).
   */
  static async restoreStock(client, productId, quantity, unitsConfig = []) {
    if (productId == null) return;
    const result = await client.query(
      `UPDATE public.productos SET stock = stock + $2, updated_at = NOW()
        WHERE id = $1 RETURNING stock, variants`,
      [productId, quantity]
    );
    const product = result.rows[0];
    const nextVariants = product ? applySizeDelta(product.variants, unitsConfig, RESTORE) : null;
    if (nextVariants) await Order.setVariants(client, productId, nextVariants);
    if (product) {
      noteStockChange(
        { stock: product.stock == null ? null : product.stock - quantity, variants: product.variants },
        { stock: product.stock, variants: nextVariants || product.variants }
      );
    }
  }

  /** Devuelve el stock de varias ventas, bloqueando productos en orden ascendente. */
  static async restoreStockForRows(client, rows) {
    for (const row of [...rows].sort(byProductId)) {
      await Order.restoreStock(client, row.product_id, row.quantity, row.units_config);
    }
  }

  /** Número de pedido nuevo: se pide UNA vez por checkout y lo comparten todas sus líneas. */
  static async nextOrderNumber(client) {
    const result = await client.query("SELECT nextval('public.ventas_order_number_seq')::int AS order_number");
    return result.rows[0].order_number;
  }

  /**
   * Inserta una línea de venta pendiente y devuelve su id. Las columnas opcionales (`idempotency_key`,
   * datos de entrega) solo viajan en el INSERT cuando tienen valor: sin ellas el statement es el de
   * siempre y no depende de los scripts 2026-10-06_idempotency_key.sql / 2026-12-08_ventas_delivery_contact.sql.
   * Un 23505 del índice único lo resuelve el caller.
   */
  static async insertPending(client, row) {
    const columns = [
      ['buyer_name', row.buyerName || null],
      ['buyer_email', row.buyerEmail || null],
      ['user_id', row.userId || null],
      ['product_id', row.productId],
      ['product_name', row.productName],
      ['product_image', row.productImage || null],
      ['quantity', row.quantity],
      ['unit_price', row.unitPrice],
      ['total_price', row.totalPrice],
      ['units_config', JSON.stringify(row.unitsConfig || [])],
      ['payment_method', row.paymentMethod],
      ['shipping_method', row.shippingMethod || null],
      ['mp_external_reference', row.mpExternalReference || null],
      ['order_number', row.orderNumber ?? null],
      ...optionalInsertColumns(row),
    ];
    const names = columns.map(([name]) => name);
    const placeholders = columns.map((_, index) => `$${index + 1}`);
    const result = await client.query(
      `INSERT INTO public.ventas (${names.join(', ')}, payment_status)
       VALUES (${placeholders.join(', ')}, 'pendiente')
       RETURNING id`,
      columns.map(([, value]) => value)
    );
    return result.rows[0].id;
  }

  static async setStatus(client, id, status) {
    await client.query('UPDATE public.ventas SET payment_status = $2 WHERE id = $1::uuid', [id, status]);
  }

  /** Registra la respuesta del nudge post-WhatsApp ('origin') de una orden. */
  static async setOrigin(client, id, origin) {
    await client.query('UPDATE public.ventas SET origin = $2 WHERE id = $1::uuid', [id, origin]);
  }

  /** Cancela ventas `pendiente` ya bloqueadas por el caller y devuelve su stock. */
  static async cancelLockedPending(client, rows) {
    const pending = rows.filter((row) => row.payment_status === 'pendiente');
    for (const row of pending) await Order.setStatus(client, row.id, 'cancelado');
    await Order.restoreStockForRows(client, pending);
    return pending.length;
  }

  /**
   * Órdenes de MP pendientes cuyo plazo venció, las más viejas primero (candidatas a expirar).
   * `skipReferences`: compras ya consultadas hace poco y retenidas. Sin excluirlas, las
   * `limit` más viejas serían siempre las mismas retenidas (pago en curso, MP caído) y las
   * vencidas más nuevas nunca llegarían a evaluarse (stock acaparado de más).
   */
  static async findStaleMpOrders(mpExpiryMinutes, limit, skipReferences = []) {
    const result = await pool.query(
      `SELECT id, mp_external_reference, review_reason, created_at
         FROM public.ventas
        WHERE payment_method = 'mp' AND payment_status = 'pendiente'
          AND created_at < NOW() - ($1 || ' minutes')::interval
          AND (mp_external_reference IS NULL OR mp_external_reference <> ALL($3::text[]))
        ORDER BY created_at
        LIMIT $2`,
      [String(mpExpiryMinutes), limit, skipReferences.map(String)]
    );
    return result.rows;
  }

  /** Pasa a `expirado` las ventas indicadas que sigan pendientes y devuelve su stock. */
  static async expireMpByIds(ids) {
    return Order.expirePending({ method: 'mp', ids });
  }

  /** Expira las transferencias pendientes con más de `transferExpiryHours` y devuelve su stock. */
  static async expireStaleTransfers(transferExpiryHours) {
    return Order.expirePending({ method: 'transfer', olderThanHours: transferExpiryHours });
  }

  /**
   * Expira ventas `pendiente` (por ids o por antigüedad) y devuelve el stock que el
   * trigger `trg_decrement_stock` descontó al insertarlas. Bloquea primero en orden
   * de `id` (CTE) y solo toca filas todavía `pendiente`: una venta pagada entre
   * medio no se pisa.
   */
  static async expirePending({ method, ids = null, olderThanHours = null }) {
    if (ids !== null && ids.length === 0) return 0;
    const filter = ids !== null
      ? 'AND id = ANY($2::uuid[])'
      : "AND created_at < NOW() - ($2 || ' hours')::interval";
    return withTransaction('expire_pending', async (client) => {
      const result = await client.query(
        `WITH locked AS (
           SELECT id FROM public.ventas
            WHERE payment_method = $1 AND payment_status = 'pendiente' ${filter}
            ORDER BY id
              FOR UPDATE
         )
         UPDATE public.ventas v SET payment_status = 'expirado'
           FROM locked
          WHERE v.id = locked.id AND v.payment_status = 'pendiente'
          RETURNING v.product_id, v.quantity, v.units_config`,
        [method, ids !== null ? ids : String(olderThanHours)]
      );
      await Order.restoreStockForRows(client, result.rows);
      return result.rowCount;
    });
  }
}

module.exports = Order;
