const crypto = require('crypto');
const express = require('express');
const router = express.Router();
const {
  login, refresh, logout, resendConfirmation, forgotPassword, REFRESH_COOKIE_NAME,
} = require('../controllers/authController');
const { createRateLimit } = require('../middleware/rateLimit');
const { noStore } = require('../middleware/httpCache');
const { requireTrustedOrigin } = require('../middleware/requireTrustedOrigin');

// Credenciales de sesión: nunca cacheables.
router.use(noStore);

// Es el endpoint clásico de fuerza bruta: lleva el límite más estricto.
const loginLimit = createRateLimit({ name: 'auth-login', windowMs: 60 * 1000, max: 10 });

// El refresh se dispara solo (timer proactivo en el frontend, más el arranque
// de cada pestaña), no lo escribe un humano: techo más alto pero acotado para
// no dejarlo abierto a abuso si alguien scriptea contra el endpoint.
const refreshLimit = createRateLimit({ name: 'auth-refresh', windowMs: 60 * 1000, max: 30 });

// Además, por refresh token (hash, nunca el valor): un mismo token reenviado en loop desde
// varias IPs no puede gastar la cuota de Supabase Auth, que es por la IP del backend.
const refreshCookieHash = (req) => crypto
  .createHash('sha256')
  .update(String(req.cookies?.[REFRESH_COOKIE_NAME]))
  .digest('hex');
const refreshTokenLimit = createRateLimit({
  name: 'auth-refresh-token',
  windowMs: 60 * 1000,
  max: 10,
  keyGenerator: refreshCookieHash,
  skip: (req) => !req.cookies?.[REFRESH_COOKIE_NAME],
});

const logoutLimit = createRateLimit({ name: 'auth-logout', windowMs: 60 * 1000, max: 20 });

// Límite por IP como defensa adicional; el límite real (3 cada 24hs) es por
// email y vive en emailActionLimiter, aplicado dentro del controller.
const resendConfirmationLimit = createRateLimit({ name: 'auth-resend-confirmation', windowMs: 5 * 60 * 1000, max: 10 });
const forgotPasswordLimit = createRateLimit({ name: 'auth-forgot-password', windowMs: 5 * 60 * 1000, max: 10 });

router.post('/login', requireTrustedOrigin, loginLimit, login);
router.post('/refresh', requireTrustedOrigin, refreshLimit, refreshTokenLimit, refresh);
router.post('/logout', requireTrustedOrigin, logoutLimit, logout);
router.post('/resend-confirmation', resendConfirmationLimit, resendConfirmation);
router.post('/forgot-password', forgotPasswordLimit, forgotPassword);

module.exports = router;
