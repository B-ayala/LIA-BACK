/**
 * Ids de `ventas` (uuid). Se validan en el borde: un id que no es UUID nunca
 * llega a un `$1::uuid` (Postgres lo rechazaría con 22P02 y terminaría en 500).
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isUuid = (value) => typeof value === 'string' && UUID_PATTERN.test(value);

const MAX_ORDER_IDS = 50;

/** Lista de 1..50 uuids sin repetir (en minúsculas), o null si el body no cumple. */
const parseOrderIds = (raw) => {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ORDER_IDS) return null;
  if (!raw.every(isUuid)) return null;
  return [...new Set(raw.map((id) => id.toLowerCase()))];
};

module.exports = { isUuid, parseOrderIds };
