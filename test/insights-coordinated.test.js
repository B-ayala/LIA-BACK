const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { installFakeDatabase, installFakeSupabaseAuth, startApp } = require('./helpers/harness');

const ADMIN = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: 'admin@example.test' };
const USER = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'user@example.test' };
const ROLES = { [ADMIN.id]: 'admin', [USER.id]: 'user' };
const ROW = {
  id: 'v1', buyer_name: 'Ana', buyer_email: 'ana@example.test', product_name: 'Sandalia', quantity: 1,
  total_price: 50000, dispatch_status: 'pendiente', delivery_phone: '11 2345-6789',
  delivery_locality: 'Ramos Mejía', delivery_address: null, created_at: '2026-12-08T12:00:00Z', age_seconds: 7200,
};

const pool = installFakeDatabase((sql, params) => {
  if (sql.startsWith('SELECT id, role, name FROM public.profiles')) {
    return { rows: [{ id: params[0], role: ROLES[params[0]] || 'user', name: 'Test' }] };
  }
  if (sql.includes('FROM public.ventas') && sql.includes('delivery_phone')) return { rows: [ROW] };
  return undefined;
});
installFakeSupabaseAuth({ 'admin-token': ADMIN, 'user-token': USER });

let app;
before(async () => {
  app = await startApp([['/api/admin/insights', 'routes/insightsRoutes.js']]);
});
after(() => app.close());
beforeEach(() => { pool.queries.length = 0; });

const get = (token) => fetch(`${app.baseUrl}/api/admin/insights/deliveries-to-coordinate`, {
  headers: token ? { Authorization: `Bearer ${token}` } : {},
});

describe('GET /api/admin/insights/deliveries-to-coordinate', () => {
  test('admin: lista las ventas pagadas a coordinar con los datos de contacto y acción de WhatsApp', async () => {
    const res = await get('admin-token');
    assert.equal(res.status, 200);
    const { insight } = await res.json();
    assert.equal(insight.id, 'deliveries-to-coordinate');
    assert.equal(insight.severity, 'warning');
    assert.equal(insight.metrics[0].value, 1);
    assert.equal(insight.table.rows[0].delivery_locality, 'Ramos Mejía');
    assert.deepEqual(insight.table.rowAction, { kind: 'contact-whatsapp', label: 'Escribir por WhatsApp', phoneKey: 'delivery_phone' });

    const query = pool.queries.find((q) => q.sql.includes('delivery_phone'));
    // Solo 'coordinar', pagadas y sin despachar: los retiros en local tienen su propia consulta.
    assert.equal(query.params[0], 'coordinar');
    assert.deepEqual(query.params[1], ['pendiente', 'en_preparacion']);
    assert.match(query.sql, /payment_status = 'pagado'/);
  });

  test('usuario común: 403', async () => {
    assert.equal((await get('user-token')).status, 403);
  });

  test('sin sesión: 401', async () => {
    assert.equal((await get()).status, 401);
  });
});
