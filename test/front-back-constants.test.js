const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

// N-014 (auditoría 2026-12-05): ventanas de vencimiento y tope por línea están escritos en los
// dos repos. Este test los ata: si alguien cambia uno solo, falla. El front vive en otro repo
// (LIA-FRONT); en la carpeta de trabajo está al lado, en CI puede no estar y el test se saltea.
const FRONT_SRC = path.resolve(__dirname, '../../../FRONT/damiana-bella/src');
const hasFront = fs.existsSync(FRONT_SRC);

const { MP_EXPIRY_MINUTES } = require('../utils/mpPreference');
const { TRANSFER_EXPIRY_HOURS } = require('../services/orderMaintenance');
const { MP_INFLIGHT_MAX_HOURS } = require('../services/staleOrderSweep');
const { maxQuantityPerLine } = require('../utils/checkoutRules');

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

const readFront = (relative) => fs.readFileSync(path.join(FRONT_SRC, relative), 'utf8');

/** Evalúa expresiones simples del front como `15 * 60 * 1000` o `5 * HOUR_MS`. */
const frontConstant = (source, name) => {
  const match = source.match(new RegExp(`const ${name}${String.raw`\s*=\s*([^;]+);`}`));
  assert.ok(match, `no encontré ${name} en el front`);
  const expression = match[1].replace(/\bMINUTE_MS\b/g, String(MINUTE_MS)).replace(/\bHOUR_MS\b/g, String(HOUR_MS));
  assert.match(expression, /^[\d\s*_]+$/, `${name} tiene una forma inesperada: ${expression}`);
  return expression.split('*').reduce((product, factor) => product * Number(factor.trim().replace(/_/g, '')), 1);
};

test('ventana de pago de MP: preferencia del back = checkout y Ventas del front', { skip: !hasFront }, () => {
  assert.equal(frontConstant(readFront('users/pages/checkout/mpDeadline.ts'), 'MP_PAYMENT_WINDOW_MS'), MP_EXPIRY_MINUTES * MINUTE_MS);
  assert.equal(frontConstant(readFront('admin/pages/Sales/salesQueries.ts'), 'MP_PAYMENT_WINDOW_MS'), MP_EXPIRY_MINUTES * MINUTE_MS);
});

test('vencimiento de transferencias: barrido del back = estado que muestra Ventas', { skip: !hasFront }, () => {
  assert.equal(frontConstant(readFront('admin/pages/Sales/salesQueries.ts'), 'TRANSFER_EXPIRY_MS'), TRANSFER_EXPIRY_HOURS * HOUR_MS);
});

test('tope de retención de un pago de MP en curso: back = Ventas', { skip: !hasFront }, () => {
  assert.equal(frontConstant(readFront('admin/pages/Sales/salesQueries.ts'), 'MP_HOLD_MS'), MP_INFLIGHT_MAX_HOURS * HOUR_MS);
});

test('tope de unidades por línea: checkout del back = carrito del front (N-005)', { skip: !hasFront }, () => {
  const previous = process.env.MAX_QUANTITY_PER_LINE;
  delete process.env.MAX_QUANTITY_PER_LINE;
  try {
    assert.equal(frontConstant(readFront('utils/productVariants.ts'), 'MAX_QUANTITY_PER_LINE'), maxQuantityPerLine());
  } finally {
    if (previous !== undefined) process.env.MAX_QUANTITY_PER_LINE = previous;
  }
});
