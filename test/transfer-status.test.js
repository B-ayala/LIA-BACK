const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { installFakeDatabase, installFakeSupabaseAuth, startApp } = require('./helpers/harness');

const NOW = Date.parse('2026-12-16T15:00:00.000Z');
const MINUTE_MS = 60 * 1000;
const USER = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'user@example.test', role: 'user' };
const OTHER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const line = (overrides = {}) => ({
  payment_method: 'transfer', payment_status: 'pendiente', user_id: USER.id,
  created_at: new Date(NOW - 10 * MINUTE_MS), ...overrides,
});

const OWN = 'dddddddd-dddd-4ddd-8ddd-000000000001';
const FOREIGN = 'dddddddd-dddd-4ddd-8ddd-000000000002';
const ROWS = {
  [OWN]: { id: OWN, ...line({ created_at: new Date() }) },
  [FOREIGN]: { id: FOREIGN, ...line({ user_id: OTHER_ID, created_at: new Date() }) },
};

const pool = installFakeDatabase((sql, params) => {
  if (sql.startsWith('SELECT id, role, name FROM public.profiles')) {
    return params[0] === USER.id ? { rows: [{ id: USER.id, role: 'user', name: 'Test' }] } : { rows: [] };
  }
  if (sql.includes('FROM public.ventas WHERE id = ANY($1::uuid[])')) {
    return { rows: params[0].map((id) => ROWS[id]).filter(Boolean) };
  }
  return undefined;
});
// Después del fake: el módulo carga Order → config/database.
const { summarizeTransferStatus } = require('../utils/transferStatus');
const { TRANSFER_EXPIRY_HOURS } = require('../services/orderMaintenance');

const EXPIRY_SECONDS = TRANSFER_EXPIRY_HOURS * 3600;

describe('summarizeTransferStatus', () => {
  test('pendiente y en plazo: pending con los segundos que quedan', () => {
    assert.deepEqual(summarizeTransferStatus([line()], USER, NOW),
      { status: 'pending', expiresInSeconds: EXPIRY_SECONDS - 600 });
  });

  test('confirmada por el admin: paid', () => {
    assert.deepEqual(summarizeTransferStatus([line({ payment_status: 'pagado' })], USER, NOW),
      { status: 'paid', expiresInSeconds: null });
  });

  for (const status of ['cancelado', 'expirado']) {
    test(`${status}: closed`, () => {
      assert.equal(summarizeTransferStatus([line({ payment_status: status })], USER, NOW).status, 'closed');
    });
  }

  test('pendiente pero vencida por tiempo (el sweep todavía no corrió): closed', () => {
    const late = line({ created_at: new Date(NOW - (TRANSFER_EXPIRY_HOURS * 60 + 1) * MINUTE_MS) });
    assert.equal(summarizeTransferStatus([late], USER, NOW).status, 'closed');
  });

  test('orden ajena: closed, igual que inexistente (no revela su estado)', () => {
    assert.equal(summarizeTransferStatus([line({ user_id: OTHER_ID, payment_status: 'pagado' })], USER, NOW).status, 'closed');
    assert.equal(summarizeTransferStatus([], USER, NOW).status, 'closed');
  });

  test('una orden de Mercado Pago no cuenta como transferencia', () => {
    assert.equal(summarizeTransferStatus([line({ payment_method: 'mp' })], USER, NOW).status, 'closed');
  });
});

describe('POST /api/orders/transfer-status', () => {
  installFakeSupabaseAuth({ 'user-token': { id: USER.id, email: USER.email } });

  let app;
  before(async () => {
    app = await startApp([['/api/orders', 'routes/orderRoutes.js']]);
  });
  after(() => app.close());

  const call = async (body, token = 'user-token') => {
    const response = await fetch(`${app.baseUrl}/api/orders/transfer-status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };

  test('pedido propio pendiente: pending con plazo', async () => {
    const { status, body } = await call({ orderIds: [OWN] });
    assert.equal(status, 200);
    assert.equal(body.status, 'pending');
    assert.ok(body.expiresInSeconds > 0 && body.expiresInSeconds <= EXPIRY_SECONDS);
  });

  test('NEGATIVO: pedido ajeno se informa como cerrado, sin plazo', async () => {
    const { status, body } = await call({ orderIds: [FOREIGN] });
    assert.equal(status, 200);
    assert.deepEqual({ status: body.status, expiresInSeconds: body.expiresInSeconds }, { status: 'closed', expiresInSeconds: null });
  });

  test('NEGATIVO: sin sesión -> 401', async () => {
    const { status } = await call({ orderIds: [OWN] }, null);
    assert.equal(status, 401);
  });

  test('NEGATIVO: ids que no son uuid -> 400 sin tocar la base', async () => {
    pool.queries.length = 0;
    const { status, body } = await call({ orderIds: ['1 OR 1=1'] });
    assert.equal(status, 400);
    assert.equal(body.code, 'INVALID_ORDER_IDS');
    assert.equal(pool.queries.some((q) => q.sql.includes('ventas')), false);
  });

  test('NEGATIVO: lista vacía o sin body -> 400', async () => {
    assert.equal((await call({ orderIds: [] })).status, 400);
    assert.equal((await call({})).status, 400);
  });

  test('es solo lectura: no hace UPDATE', async () => {
    pool.queries.length = 0;
    await call({ orderIds: [OWN] });
    assert.equal(pool.queries.some((q) => /^\s*(UPDATE|INSERT|DELETE)/i.test(q.sql)), false);
  });
});
