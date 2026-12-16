const { isOrderOwnerOrAdmin } = require('./orderAccess');
const { secondsUntilTransferExpiry } = require('./transferDeadline');

/**
 * Estado de un pedido por transferencia visto por el comprador (panel "Pedido creado" del checkout):
 *  - pending: la reserva sigue activa y queda plazo para transferir.
 *  - paid:    el admin ya confirmó la transferencia.
 *  - closed:  cancelado, expirado, vencido por tiempo o ajeno/inexistente.
 */
const TRANSFER_STATUS = Object.freeze({ pending: 'pending', paid: 'paid', closed: 'closed' });

const CLOSED = Object.freeze({ status: TRANSFER_STATUS.closed, expiresInSeconds: null });

/**
 * Resume las líneas de un pedido. Solo cuentan las transferencias del propio usuario (o admin):
 * una orden ajena se informa igual que una inexistente, así no se revela su estado.
 */
const summarizeTransferStatus = (orders, user, now = Date.now()) => {
  const own = orders.filter((order) => order.payment_method === 'transfer' && isOrderOwnerOrAdmin(user, order));
  if (own.some((order) => order.payment_status === 'pagado')) {
    return { status: TRANSFER_STATUS.paid, expiresInSeconds: null };
  }
  const pending = own.filter((order) => order.payment_status === 'pendiente');
  const expiresInSeconds = secondsUntilTransferExpiry(pending, now);
  // 0 = venció pero el sweep todavía no la pasó a 'expirado': para el comprador ya está cerrada.
  if (!expiresInSeconds) return CLOSED;
  return { status: TRANSFER_STATUS.pending, expiresInSeconds };
};

module.exports = { TRANSFER_STATUS, summarizeTransferStatus };
