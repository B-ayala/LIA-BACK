const { TRANSFER_EXPIRY_HOURS } = require('../services/orderMaintenance');

const HOUR_MS = 60 * 60 * 1000;
const SECOND_MS = 1000;

/**
 * Segundos que faltan para que el sweep libere la reserva de una compra por transferencia.
 * Usa el mismo criterio que `Order.expireStaleTransfers` (created_at + TRANSFER_EXPIRY_HOURS);
 * si hay varias líneas, manda la más antigua porque es la primera que se libera.
 * @returns {number|null} 0 si ya venció; null si no hay líneas pendientes.
 */
const secondsUntilTransferExpiry = (orders, now = Date.now()) => {
  if (orders.length === 0) return null;
  const oldest = Math.min(...orders.map((order) => new Date(order.created_at).getTime()));
  const remainingMs = oldest + TRANSFER_EXPIRY_HOURS * HOUR_MS - now;
  return Math.max(0, Math.floor(remainingMs / SECOND_MS));
};

module.exports = { secondsUntilTransferExpiry };
