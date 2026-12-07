/**
 * Middleware de autenticación para Supabase
 *
 * Uso en rutas protegidas:
 * router.get('/protected', authMiddleware, controllerFunction)
 */

const https = require('https');
const crypto = require('crypto');
const { pool } = require('../config/database');
const { caches, TTL } = require('../utils/cache');
const logger = require('../utils/logger');
const { clientIp, ipKey } = require('./rateLimit');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || '';

/**
 * Clave de caché del token: SHA-256, nunca el token en claro. Aunque la caché
 * es en memoria, un dump de proceso o un log accidental no debe filtrar
 * credenciales reutilizables.
 */
const tokenCacheKey = (token) => `token:${crypto.createHash('sha256').update(token).digest('hex')}`;

/**
 * Verifica el access token contra Supabase Auth (GET /auth/v1/user).
 * Supabase valida firma, expiración y revocación, y devuelve el usuario.
 * @returns {Promise<{id: string}|null>} usuario verificado, o null si el token no es válido.
 */
const SUPABASE_VERIFY_TIMEOUT_MS = 3000;
const HTTP_OK = 200;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR = 500;

/**
 * Un 5xx o 429 de Supabase Auth NO dice nada del token: se propaga como falla de infraestructura
 * (503 reintentable, nunca cacheada). Solo un 4xx distinto de 429 es un rechazo definitivo del token.
 */
const settleNonOk = (statusCode, resolve, reject) => {
  if (statusCode >= HTTP_SERVER_ERROR || statusCode === HTTP_TOO_MANY_REQUESTS) {
    const error = new Error(`supabase auth respondió ${statusCode}`);
    error.code = 'SUPABASE_AUTH_UNAVAILABLE';
    return reject(error);
  }
  return resolve(null);
};

const verifySupabaseToken = (token) =>
  new Promise((resolve, reject) => {
    const { hostname, pathname } = new URL(`${SUPABASE_URL}/auth/v1/user`);
    const request = https.request(
      {
        hostname,
        path: pathname,
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, apikey: SUPABASE_ANON_KEY },
      },
      (response) => {
        let data = '';
        response.on('data', (chunk) => { data += chunk; });
        response.on('end', () => {
          if (response.statusCode !== HTTP_OK) return settleNonOk(response.statusCode, resolve, reject);
          try {
            const user = JSON.parse(data);
            resolve(user && user.id ? user : null);
          } catch {
            resolve(null);
          }
        });
      }
    );
    // Sin timeout, un Supabase Auth lento deja colgada cada request autenticada ocupando un slot del bulkhead.
    request.setTimeout(SUPABASE_VERIFY_TIMEOUT_MS, () => request.destroy(new Error('supabase auth timeout')));
    request.on('error', reject);
    request.end();
  });

// Un access token real mide ~1 kB; arriba de esto es basura o un intento de abuso.
const MAX_TOKEN_LENGTH = 4096;
// Un token nunca lleva espacios ni caracteres de control: ni vale la pena preguntarle a Supabase.
const WHITESPACE_OR_CONTROL = /[\s\u0000-\u001f\u007f]/;
// Tolerancia de reloj entre este servidor y Supabase antes de dar un token por vencido.
const EXPIRY_CLOCK_SKEW_SECONDS = 30;

/** `exp` (segundos epoch) de un JWT, sin verificar la firma; null si no se puede leer. */
const tokenExpiry = (token) => {
  const segments = String(token).split('.');
  if (segments.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(segments[1], 'base64url').toString('utf8'));
    return typeof payload?.exp === 'number' ? payload.exp : null;
  } catch {
    return null;
  }
};

/**
 * Descarta sin consultar a Supabase lo que no puede ser un token válido: demasiado
 * largo, o un JWT cuyo `exp` ya pasó. Cada token inválido cuesta un round trip HTTPS
 * y un slot del bulkhead (y no se cachea a propósito), así que un cliente que insiste
 * con un token vencido, o un script con tokens basura, no debe generar tráfico hacia Auth.
 * No verifica firma: un token bien formado y vigente pero falso igual se consulta.
 */
const isClearlyUnusableToken = (token) => {
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH || WHITESPACE_OR_CONTROL.test(token)) return true;
  const expiry = tokenExpiry(token);
  return expiry !== null && expiry < Math.floor(Date.now() / 1000) - EXPIRY_CLOCK_SKEW_SECONDS;
};

/**
 * Resuelve el usuario de la request: verifica el token contra Supabase y lee su rol de `profiles`.
 * `rejectedBySupabase` distingue "Supabase dijo que el token no vale" (se puede recordar) de "el token
 * es válido pero todavía no hay perfil" (no se recuerda).
 * @returns {Promise<{user: object|null, rejectedBySupabase: boolean}>}
 */
const resolveRequestUser = async (token) => {
  const supabaseUser = await verifySupabaseToken(token);
  if (!supabaseUser) return { user: null, rejectedBySupabase: true };

  const result = await pool.query(
    'SELECT id, role, name FROM public.profiles WHERE id = $1',
    [supabaseUser.id]
  );
  if (result.rows.length === 0) return { user: null, rejectedBySupabase: false };

  const profile = result.rows[0];
  return {
    rejectedBySupabase: false,
    user: {
      id: profile.id,
      name: profile.name,
      email: supabaseUser.email || null,
      role: profile.role || 'user',
      // Versión de los Términos que tildó al crear la cuenta (metadato de Supabase); null en cuentas anteriores.
      termsVersion: supabaseUser.user_metadata?.terms_version ?? null,
    },
  };
};

/**
 * Igual que `resolveRequestUser`, pero con caché y single-flight.
 *
 * Sin esto, CADA request autenticada hace un round trip HTTPS a Supabase Auth
 * más una query a `profiles`: navegar el panel admin dispara decenas de
 * verificaciones idénticas del mismo token y la latencia externa se vuelve el
 * cuello de botella bajo carga.
 *
 * Trade-off explícito: un token revocado puede seguir siendo aceptado hasta
 * `CACHE_TTL_AUTH_SECONDS` (30 s por defecto, `0` desactiva la caché).
 *
 * Caché NEGATIVA (`caches.authRejected`, por hash del token, con tope de entradas): un token que
 * Supabase rechazó con un 4xx no se vuelve a consultar durante `CACHE_TTL_AUTH_REJECTED_SECONDS`; un
 * script que repite un token falso no genera un round trip HTTPS por request. Una falla de
 * infraestructura (timeout, 5xx, 429) lanza antes de llegar acá y jamás se recuerda como "inválido".
 */
const resolveRequestUserCached = async (token) => {
  // Sin llamar a Supabase: un token claramente inservible no puede ser válido.
  if (isClearlyUnusableToken(token)) return null;
  if (!(TTL.auth > 0)) return (await resolveRequestUser(token)).user;

  const key = tokenCacheKey(token);
  const cached = caches.auth.get(key);
  if (cached) return cached;
  if (TTL.authRejected > 0 && caches.authRejected.get(key)) return null;

  const { user, rejectedBySupabase } = await caches.auth.single(key, () => resolveRequestUser(token));
  if (user) caches.auth.set(key, user, TTL.auth);
  else if (rejectedBySupabase) caches.authRejected.set(key, true, TTL.authRejected);
  return user;
};

const AUTH_RETRY_AFTER_SECONDS = 2;

const authConfigured = () => Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);

/**
 * Presupuesto de tokens rechazados por IP (S-005, auditoría 2026-12-05). La caché negativa es por
 * hash del token: un script que inventa un JWT distinto en cada request (bien formado y con `exp`
 * futuro) pasaba igual a Supabase Auth cada vez. Pasado el tope, esa IP recibe 429 sin consulta
 * externa hasta que termine la ventana. Un usuario real casi nunca manda un token inválido
 * (el front renueva antes de que venza), así que el tope no lo alcanza.
 */
const REJECTED_TOKENS_PER_IP = 30;
const REJECTED_WINDOW_MS = 60 * 1000;
const MAX_TRACKED_IPS = 10000;
const rejectedByIp = new Map();

const rejectedEntry = (key, now) => {
  const entry = rejectedByIp.get(key);
  return entry && now - entry.windowStart < REJECTED_WINDOW_MS ? entry : null;
};

const isOverRejectedBudget = (key, now = Date.now()) => {
  const entry = rejectedEntry(key, now);
  return Boolean(entry) && entry.count >= REJECTED_TOKENS_PER_IP;
};

const recordRejectedToken = (key, now = Date.now()) => {
  const entry = rejectedEntry(key, now);
  if (entry) {
    entry.count += 1;
    return;
  }
  // Tope de memoria: con demasiadas IPs distintas se empieza de cero (el límite general por IP sigue).
  if (rejectedByIp.size >= MAX_TRACKED_IPS) rejectedByIp.clear();
  rejectedByIp.set(key, { count: 1, windowStart: now });
};

const requestIpKey = (req) => ipKey(clientIp(req));

const retryAfterSeconds = (key, now = Date.now()) => {
  const entry = rejectedEntry(key, now);
  return entry ? Math.max(1, Math.ceil((entry.windowStart + REJECTED_WINDOW_MS - now) / 1000)) : 1;
};

/** Token Bearer del header Authorization, o null si no viene. */
const extractBearerToken = (req) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  return authHeader.substring(7);
};

/**
 * Falla de infraestructura (timeout de Supabase Auth, red, pool de la BD):
 * NO significa que el token sea inválido, así que no se responde 401 (el front
 * cerraría la sesión de un usuario legítimo). Se responde 503 reintentable.
 */
const respondAuthUnavailable = (res, error) => {
  logger.error('auth_unavailable', { error: error.message, code: error.code });
  res.setHeader('Retry-After', String(AUTH_RETRY_AFTER_SECONDS));
  return res.status(503).json({
    success: false,
    code: 'AUTH_UNAVAILABLE',
    message: 'No pudimos validar tu sesión en este momento. Reintentá en unos segundos.',
  });
};

const authMiddleware = async (req, res, next) => {
  if (!authConfigured()) {
    logger.error('auth_not_configured', { missing: 'SUPABASE_URL / SUPABASE_ANON_KEY' });
    return res.status(503).json({
      success: false,
      message: 'Servicio de autenticación no disponible',
    });
  }

  const token = extractBearerToken(req);
  if (!token) {
    return res.status(401).json({
      success: false,
      message: 'Token de autenticación requerido',
    });
  }

  const ip = requestIpKey(req);
  if (isOverRejectedBudget(ip)) {
    res.setHeader('Retry-After', String(retryAfterSeconds(ip)));
    logger.warn('auth_rejected_budget_exceeded', { path: req.baseUrl });
    return res.status(429).json({
      success: false,
      code: 'TOO_MANY_INVALID_TOKENS',
      message: 'Demasiados intentos con una sesión inválida. Esperá un minuto y volvé a ingresar.',
    });
  }

  let user;
  try {
    user = await resolveRequestUserCached(token);
  } catch (error) {
    // `resolveRequestUser` devuelve null ante un token inválido; si lanza, es infraestructura.
    return respondAuthUnavailable(res, error);
  }

  if (!user) {
    recordRejectedToken(ip);
    return res.status(401).json({
      success: false,
      message: 'Token inválido o expirado',
    });
  }

  req.user = user;
  req.token = token;
  return next();
};

/**
 * Autenticación opcional para endpoints públicos que muestran más a un admin.
 * Sin token, con token inválido o ante una falla de infraestructura la request
 * sigue como anónima (el público siempre ve menos, nunca más). Si el token es
 * válido, deja `req.user` igual que `authMiddleware`.
 */
const optionalAuth = async (req, _res, next) => {
  const token = extractBearerToken(req);
  if (!token || !authConfigured()) return next();
  // Sobre el tope de tokens rechazados, sigue como anónimo sin consultar a Supabase.
  const ip = requestIpKey(req);
  if (isOverRejectedBudget(ip)) return next();

  try {
    const user = await resolveRequestUserCached(token);
    if (user) {
      req.user = user;
      req.token = token;
    } else {
      recordRejectedToken(ip);
    }
  } catch (error) {
    logger.warn('optional_auth_degraded', { error: error.message });
  }
  return next();
};

/**
 * Nivel de aseguramiento de la sesión (`aal` del JWT de Supabase: aal1 = solo contraseña,
 * aal2 = además segundo factor). Se lee SIN verificar firma a propósito: `authMiddleware`
 * ya validó el token contra Supabase Auth, así que acá solo se interpreta su contenido.
 */
const tokenAssuranceLevel = (token) => {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    return payload && typeof payload.aal === 'string' ? payload.aal : null;
  } catch {
    return null;
  }
};

/**
 * MFA para admin, opt-in: con `ADMIN_REQUIRE_MFA=true` las rutas admin exigen una sesión aal2.
 * NO activar hasta que el panel tenga el enrolamiento/desafío TOTP de Supabase, o el admin
 * queda bloqueado (ver SEC-A04 en SECURITY_AUDIT_REPORT.md).
 */
const mfaRequired = () => String(process.env.ADMIN_REQUIRE_MFA || '').trim().toLowerCase() === 'true';

/**
 * Middleware para validar rol de administrador
 * Debe usarse DESPUÉS de authMiddleware
 */
const adminMiddleware = (req, res, next) => {
  try {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: 'Usuario no autenticado'
      });
    }

    if (req.user.role !== 'admin') {
      return res.status(403).json({
        success: false,
        message: 'Acceso denegado: se requieren permisos de administrador'
      });
    }

    if (mfaRequired() && tokenAssuranceLevel(req.token) !== 'aal2') {
      logger.warn('admin_mfa_required', { userId: req.user.id });
      return res.status(403).json({
        success: false,
        code: 'MFA_REQUIRED',
        message: 'Se requiere verificación en dos pasos para operar como administrador'
      });
    }

    next();
  } catch (error) {
    // El detalle va al log: `error.message` puede traer internals y no se le muestra al cliente.
    logger.error('admin_role_check_failed', { error: error.message });
    return res.status(500).json({
      success: false,
      message: 'Error al validar rol'
    });
  }
};

module.exports = {
  authMiddleware,
  optionalAuth,
  adminMiddleware,
  tokenAssuranceLevel,
  isClearlyUnusableToken
};
