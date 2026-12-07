const { test } = require('node:test');
const assert = require('node:assert/strict');
const { installFakeDatabase, abs } = require('./helpers/harness');

// N-017 (auditoría 2026-12-05): el aviso de arranque cubre todas las columnas que agregaron
// los scripts de db/migrations, de ventas y de productos, con el script exacto que falta.
let presentColumns = [];
installFakeDatabase((sql) => {
  if (sql.includes('information_schema.columns')) return { rows: presentColumns };
  return undefined;
});

const OrderPayment = require(abs('models/OrderPayment.js'));

test('base completa: no falta nada', async () => {
  presentColumns = [
    ...['paid_at', 'dispatched_at', 'cancelled_at', 'user_id', 'idempotency_key', 'mp_external_reference',
      'mp_payment_id', 'oversold', 'review_reason', 'order_number'].map((column_name) => ({ table_name: 'ventas', column_name })),
    { table_name: 'productos', column_name: 'hover_image_enabled' },
    { table_name: 'productos', column_name: 'transfer_price' },
  ];
  assert.deepEqual(await OrderPayment.findMissingPaymentColumns(), []);
});

test('base recién mudada sin user_id ni transfer_price: los informa con su script', async () => {
  presentColumns = presentColumns.filter((row) => row.column_name !== 'user_id' && row.column_name !== 'transfer_price');
  assert.deepEqual(await OrderPayment.findMissingPaymentColumns(), [
    { table: 'ventas', column: 'user_id', migration: '2026-09-18_add_user_id_to_ventas.sql' },
    { table: 'productos', column: 'transfer_price', migration: '2026-10-30_add_transfer_price_to_productos.sql' },
  ]);
});

test('una columna con el mismo nombre en otra tabla no cuenta', async () => {
  presentColumns = [{ table_name: 'productos', column_name: 'user_id' }];
  const missing = await OrderPayment.findMissingPaymentColumns();
  assert.ok(missing.some((entry) => entry.table === 'ventas' && entry.column === 'user_id'));
});
