const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { installFakeDatabase, installFakeSupabaseAuth, startApp } = require('./helpers/harness');

const USER = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'user@example.test' };
const OTHER = { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', email: 'otra@example.test' };

let savedCarts;
let failDatabase;
const pool = installFakeDatabase((sql, params) => {
  if (sql.startsWith('SELECT id, role, name FROM public.profiles')) {
    return { rows: [{ id: params[0], role: 'user', name: 'Test' }] };
  }
  if (!sql.includes('public.carts')) return undefined;
  if (failDatabase) throw new Error('db down');
  if (sql.startsWith('SELECT items')) {
    return { rows: savedCarts.has(params[0]) ? [{ items: savedCarts.get(params[0]) }] : [] };
  }
  savedCarts.set(params[0], JSON.parse(params[1]));
  return { rows: [] };
});
installFakeSupabaseAuth({ 'user-token': USER, 'other-token': OTHER });

let app;
before(async () => {
  app = await startApp([['/api/cart', 'routes/cartRoutes.js']]);
});
after(() => app.close());
beforeEach(() => {
  pool.queries.length = 0;
  savedCarts = new Map();
  failDatabase = false;
});

const call = (method, { token, body } = {}) => fetch(`${app.baseUrl}/api/cart`, {
  method,
  headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
});

const LINE = { productId: 53, quantity: 2, unitVariants: [{ Talle: '38', Color: 'Negro' }, { Talle: '39', Color: 'Negro' }] };

describe('GET /api/cart', () => {
  test('sin login: 401', async () => {
    assert.equal((await call('GET')).status, 401);
  });

  test('cuenta que nunca guardó: carrito vacío', async () => {
    const response = await call('GET', { token: 'user-token' });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).items, []);
  });

  test('si la base falla: 500 con mensaje humano', async () => {
    failDatabase = true;
    const response = await call('GET', { token: 'user-token' });
    assert.equal(response.status, 500);
    assert.equal((await response.json()).code, 'INTERNAL_ERROR');
  });
});

describe('PUT /api/cart', () => {
  test('sin login: 401 y no escribe', async () => {
    assert.equal((await call('PUT', { body: { items: [LINE] } })).status, 401);
    assert.equal(savedCarts.size, 0);
  });

  test('guarda y lo devuelve en la siguiente lectura (id normalizado a texto)', async () => {
    assert.equal((await call('PUT', { token: 'user-token', body: { items: [LINE] } })).status, 200);
    const body = await (await call('GET', { token: 'user-token' })).json();
    assert.deepEqual(body.items, [{ ...LINE, productId: '53' }]);
  });

  test('cada cuenta ve solo su carrito', async () => {
    await call('PUT', { token: 'user-token', body: { items: [LINE] } });
    const body = await (await call('GET', { token: 'other-token' })).json();
    assert.deepEqual(body.items, []);
  });

  test('carrito vacío: se guarda vacío (vaciar en un dispositivo vacía en todos)', async () => {
    await call('PUT', { token: 'user-token', body: { items: [LINE] } });
    assert.equal((await call('PUT', { token: 'user-token', body: { items: [] } })).status, 200);
    assert.deepEqual(savedCarts.get(USER.id), []);
  });

  const invalidBodies = {
    'sin items': {},
    'clave desconocida en el body': { items: [], userId: OTHER.id },
    'clave desconocida en la línea (precio)': { items: [{ ...LINE, unitPrice: 1 }] },
    'cantidad cero': { items: [{ ...LINE, quantity: 0, unitVariants: [] }] },
    'cantidad decimal': { items: [{ ...LINE, quantity: 1.5, unitVariants: [] }] },
    'cantidad por encima del máximo': { items: [{ productId: 1, quantity: 101 }] },
    'más opciones que unidades': { items: [{ productId: 1, quantity: 1, unitVariants: [{}, {}] }] },
    'producto repetido': { items: [{ productId: 1, quantity: 1 }, { productId: '1', quantity: 1 }] },
    'más de 50 productos': { items: Array.from({ length: 51 }, (_, index) => ({ productId: index + 1, quantity: 1 })) },
    'id vacío': { items: [{ productId: ' ', quantity: 1 }] },
  };

  for (const [name, body] of Object.entries(invalidBodies)) {
    test(`rechaza ${name}: 400 y no escribe`, async () => {
      const response = await call('PUT', { token: 'user-token', body });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).code, 'VALIDATION_ERROR');
      assert.equal(savedCarts.size, 0);
    });
  }

  test('N-005: una línea con más unidades que el tope del checkout (20) se recorta, no rechaza el carrito', async () => {
    const response = await call('PUT', { token: 'user-token', body: { items: [{ productId: 1, quantity: 25, unitVariants: Array.from({ length: 25 }, () => ({})) }] } });
    assert.equal(response.status, 200);
    const [line] = savedCarts.get(USER.id);
    assert.equal(line.quantity, 20);
    assert.equal(line.unitVariants.length, 20);
  });

  test('S-006: un carrito válido línea por línea pero de más de 128 KB responde 400 humano, no 500', async () => {
    // 20 unidades × 20 opciones de 100 caracteres ≈ 44 KB por línea: 3 líneas pasan los 128 KB.
    const unit = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`opcion-${i}`, 'x'.repeat(100)]));
    const line = (productId) => ({ productId, quantity: 20, unitVariants: Array.from({ length: 20 }, () => unit) });
    const response = await call('PUT', { token: 'user-token', body: { items: [line(1), line(2), line(3)] } });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.code, 'VALIDATION_ERROR');
    assert.ok(body.details.some((detail) => /demasiado grande/.test(detail.message)));
    assert.equal(savedCarts.size, 0);
  });

  test('si la base falla: 500', async () => {
    failDatabase = true;
    assert.equal((await call('PUT', { token: 'user-token', body: { items: [LINE] } })).status, 500);
  });
});
