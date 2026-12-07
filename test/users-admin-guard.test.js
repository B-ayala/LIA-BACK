const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { installFakeDatabase, createRes, abs } = require('./helpers/harness');

// N-011 (auditoría 2026-12-05): validación de borde en /api/users y protección entre admins.
const OWNER = '11111111-1111-4111-8111-111111111111';
const ADMIN_A = '22222222-2222-4222-8222-222222222222';
const ADMIN_B = '33333333-3333-4333-8333-333333333333';
const CUSTOMER = '44444444-4444-4444-8444-444444444444';
const PROFILES = {
  [OWNER]: { role: 'admin', is_owner: true },
  [ADMIN_A]: { role: 'admin', is_owner: false },
  [ADMIN_B]: { role: 'admin', is_owner: false },
  [CUSTOMER]: { role: 'user', is_owner: false },
};

let deletes;
const pool = installFakeDatabase((sql, params) => {
  if (sql.includes('AS target_is_admin')) {
    const target = PROFILES[params[0]] || {};
    return { rows: [{ target_is_admin: target.role === 'admin', target_is_owner: Boolean(target.is_owner), actor_is_owner: Boolean(PROFILES[params[1]]?.is_owner) }] };
  }
  if (sql.startsWith('DELETE FROM public.profiles')) { deletes.push(params[0]); return { rows: [{ name: 'x' }], rowCount: 1 }; }
  if (sql.startsWith('DELETE FROM auth.users')) return { rows: [{ id: params[0], email: 'x@example.test' }], rowCount: 1 };
  if (sql.includes('UPDATE public.profiles')) return { rows: [{ id: params[params.length - 1], role: params[0] }], rowCount: 1 };
  if (sql.includes('FROM public.profiles') && sql.includes('COUNT')) return { rows: [] };
  return undefined;
});

const { getUsers, getUserById, deleteUser, updateUser } = require(abs('controllers/userController.js'));

const run = async (handler, req) => {
  const res = createRes();
  await handler({ query: {}, params: {}, body: {}, ...req }, res);
  return res;
};

beforeEach(() => { deletes = []; pool.queries.length = 0; });

describe('validación de borde', () => {
  test('limit/offset negativos o basura no llegan a Postgres como negativos (antes: 500)', async () => {
    await run(getUsers, { query: { limit: '-5', offset: '-10' } });
    const query = pool.queries.find((q) => /LIMIT/i.test(q.sql));
    assert.ok(query, 'consultó la lista');
    assert.ok(query.params.every((value) => typeof value !== 'number' || value >= 0), JSON.stringify(query.params));
  });

  test('un :id que no es UUID responde 400 sin consultar la base', async () => {
    const res = await run(getUserById, { params: { id: 'no-es-uuid' } });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'INVALID_ID');
    assert.equal(pool.queries.length, 0);
  });
});

describe('protección entre administradores', () => {
  test('un admin común no puede eliminar a otro admin', async () => {
    const res = await run(deleteUser, { params: { id: ADMIN_B }, user: { id: ADMIN_A } });
    assert.equal(res.statusCode, 400);
    assert.match(res.body.message, /Solo el usuario principal puede eliminar/);
    assert.deepEqual(deletes, []);
  });

  test('un admin común no puede eliminarse a sí mismo', async () => {
    const res = await run(deleteUser, { params: { id: ADMIN_A }, user: { id: ADMIN_A } });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(deletes, []);
  });

  test('un admin común no puede degradar a otro admin', async () => {
    const res = await run(updateUser, { params: { id: ADMIN_B }, body: { role: 'user' }, user: { id: ADMIN_A } });
    assert.equal(res.statusCode, 400);
    assert.match(res.body.message, /Solo el usuario principal puede quitarle el rol admin/);
  });

  test('el usuario principal sí puede eliminar o degradar a un admin', async () => {
    assert.equal((await run(updateUser, { params: { id: ADMIN_B }, body: { role: 'user' }, user: { id: OWNER } })).statusCode, 200);
    assert.equal((await run(deleteUser, { params: { id: ADMIN_B }, user: { id: OWNER } })).statusCode, 200);
    assert.deepEqual(deletes, [ADMIN_B]);
  });

  test('un admin común sigue pudiendo eliminar a un cliente', async () => {
    assert.equal((await run(deleteUser, { params: { id: CUSTOMER }, user: { id: ADMIN_A } })).statusCode, 200);
  });

  test('nadie elimina al usuario principal', async () => {
    const res = await run(deleteUser, { params: { id: OWNER }, user: { id: OWNER } });
    assert.equal(res.statusCode, 400);
    assert.match(res.body.message, /usuario principal/);
  });
});
