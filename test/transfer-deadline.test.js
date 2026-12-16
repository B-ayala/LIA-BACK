const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { secondsUntilTransferExpiry } = require('../utils/transferDeadline');
const { TRANSFER_EXPIRY_HOURS } = require('../services/orderMaintenance');

const NOW = Date.parse('2026-12-08T15:00:00.000Z');
const MINUTE_MS = 60 * 1000;
const EXPIRY_SECONDS = TRANSFER_EXPIRY_HOURS * 3600;
const createdMinutesAgo = (minutes) => ({ created_at: new Date(NOW - minutes * MINUTE_MS) });

describe('secondsUntilTransferExpiry', () => {
  test('recién creada: queda el plazo completo', () => {
    assert.equal(secondsUntilTransferExpiry([createdMinutesAgo(0)], NOW), EXPIRY_SECONDS);
  });

  test('descuenta el tiempo transcurrido desde created_at', () => {
    assert.equal(secondsUntilTransferExpiry([createdMinutesAgo(30)], NOW), EXPIRY_SECONDS - 30 * 60);
  });

  test('con varias líneas manda la más antigua (es la primera que libera el sweep)', () => {
    const orders = [createdMinutesAgo(10), createdMinutesAgo(90), createdMinutesAgo(5)];
    assert.equal(secondsUntilTransferExpiry(orders, NOW), EXPIRY_SECONDS - 90 * 60);
  });

  test('vencida: devuelve 0, nunca negativo', () => {
    const expired = createdMinutesAgo(TRANSFER_EXPIRY_HOURS * 60 + 1);
    assert.equal(secondsUntilTransferExpiry([expired], NOW), 0);
  });

  test('sin líneas pendientes: null', () => {
    assert.equal(secondsUntilTransferExpiry([], NOW), null);
  });

  test('acepta created_at como string ISO (así puede llegar de pg)', () => {
    const order = { created_at: new Date(NOW - 60 * MINUTE_MS).toISOString() };
    assert.equal(secondsUntilTransferExpiry([order], NOW), EXPIRY_SECONDS - 3600);
  });
});
