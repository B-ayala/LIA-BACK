const Order = require('../models/Order');
const logger = require('../utils/logger');
const { sendError } = require('../utils/httpResponses');
const { parseOrderIds } = require('../utils/uuid');
const { summarizeTransferStatus } = require('../utils/transferStatus');

/**
 * @desc    Estado de un pedido por transferencia del propio usuario. El checkout lo consulta al
 *          recargar para no mostrar "Pedido creado" de una venta que el admin canceló o confirmó.
 *          POST (y no GET) para recibir la lista de ids en el body, como /nudge.
 * @route   POST /api/orders/transfer-status
 */
const getTransferStatus = async (req, res) => {
  const ids = parseOrderIds((req.body || {}).orderIds);
  if (!ids) return sendError(res, 400, 'INVALID_ORDER_IDS', 'Lista de órdenes inválida');

  try {
    const orders = await Order.findByIds(ids);
    return res.status(200).json({ success: true, ...summarizeTransferStatus(orders, req.user) });
  } catch (error) {
    logger.error('transfer_status_failed', { count: ids.length, code: error.code, message: error.message });
    return sendError(res, 500, 'INTERNAL_ERROR', 'No se pudo consultar el pedido');
  }
};

module.exports = { getTransferStatus };
