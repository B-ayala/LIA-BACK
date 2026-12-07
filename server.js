const dotenv = require('dotenv');
// Cargar variables de entorno ANTES de importar módulos que las usen
dotenv.config();

const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const compression = require('compression');
const { connectDB, getPoolStats, closeDB } = require('./config/database');
const { corsOptions } = require('./config/cors');
const { concurrencyLimit, concurrencyStats } = require('./middleware/concurrencyLimit');
const { createRateLimit, rateLimitStats, clientIp, ipKey } = require('./middleware/rateLimit');
const { securityHeaders } = require('./middleware/securityHeaders');
const { requestDeadline } = require('./middleware/requestDeadline');
const { requestObserver } = require('./middleware/requestObserver');
const { proxyDiagnostic } = require('./middleware/proxyDiagnostic');
const { resolveTrustProxyHops } = require('./config/trustProxy');
const { getReadiness } = require('./services/readiness');
const { metricsSnapshot, recordProcessEvent } = require('./utils/requestMetrics');
const { canSeeHealthDetail } = require('./middleware/healthAccess');
const { cacheStats } = require('./utils/cache');
const logger = require('./utils/logger');
const { pathWithoutQuery } = require('./utils/requestPath');
const authRoutes = require('./routes/authRoutes');
const userRoutes = require('./routes/userRoutes');
const cloudinaryRoutes = require('./routes/cloudinaryRoutes');
const productRoutes = require('./routes/productRoutes');
const sizeRoutes = require('./routes/sizeRoutes');
const orderRoutes = require('./routes/orderRoutes');
const withdrawalRoutes = require('./routes/withdrawalRoutes');
const termsRoutes = require('./routes/termsRoutes');
const cartRoutes = require('./routes/cartRoutes');
const contactRoutes = require('./routes/contactRoutes');
const shippingRoutes = require('./routes/shippingRoutes');
const insightsRoutes = require('./routes/insightsRoutes');
const { expireStaleOrders, warnIfPaymentMigrationMissing } = require('./services/orderMaintenance');
const mercadopago = require('./utils/mercadopago');

const app = express();

// La plataforma termina TLS en su proxy: sin esto `req.ip` sería siempre la IP
// del proxy y el rate limit trataría a todo el tráfico como un solo cliente.
// Saltos de confianza: `TRUST_PROXY_HOPS` (default 1). Con Cloudflare + Render delante son más;
// `proxyDiagnostic` loguea al arrancar lo necesario para verificar que `req.ip` sea la del cliente.
app.set('trust proxy', resolveTrustProxyHops(process.env.TRUST_PROXY_HOPS));

// Primero de todo: id de correlación y latencia por ruta incluyen a los demás middlewares.
app.use(requestObserver);
app.use(proxyDiagnostic);

// Firma de Express en las respuestas: menos información para un atacante.
app.disable('x-powered-by');

// Compresión: el catálogo es JSON muy repetitivo (baja ~70-80%). Menos bytes por
// respuesta = menos tiempo de socket abierto por request bajo carga.
app.use(compression());

// Headers de seguridad en TODA respuesta, incluidas las de error: va antes que
// CORS y que las rutas para que ninguna salida quede sin ellos.
app.use(securityHeaders);

// Middleware
app.use(cors(corsOptions));
// Solo se usa para leer la cookie httpOnly del refresh token (authRoutes):
// no se firma nada acá, Supabase ya emite el refresh token firmado.
app.use(cookieParser());
// Rate limit general de la API: techo antiflood por IP/usuario, deliberadamente
// holgado. Va ANTES de los parsers de body: un flood no debe costar CPU de parseo antes de
// ser rechazado. Los límites finos por endpoint sensible (login, checkout, insights)
// viven en cada archivo de rutas y son los que hacen el trabajo real.
app.use(
  '/api',
  createRateLimit({ name: 'api', windowMs: 60 * 1000, max: 1200 })
);

// Límite explícito de body: un payload gigante consume memoria y CPU de parseo
// antes de llegar a cualquier validación. Auth recibe solo email, contraseña y
// token de captcha (≤4096): se parsea primero con un tope chico; el parser
// global de abajo saltea los bodies ya parseados.
app.use('/api/auth', express.json({ limit: '8kb' }));
// El carrito se valida contra 128 KB (schemas/cartSchema.js): un body mayor ni se parsea.
app.use('/api/cart', express.json({ limit: '160kb' }));
app.use(express.json({ limit: '256kb' }));

// Control de concurrencia: sólo N handlers tocan la base a la vez; el resto
// espera en cola acotada y, si se llena, recibe 503 rápido (load shedding).
app.use('/api', concurrencyLimit);

// Rutas. /api/orders queda sin `requestDeadline` a propósito (ver el middleware).
const deadline = requestDeadline();
app.use('/api/auth', deadline, authRoutes);
// Panel admin: además del techo general, un límite propio por IP antes de verificar el token
// (S-005): tokens inventados bien formados cuestan una consulta a Supabase Auth cada uno.
const adminIpLimit = createRateLimit({
  name: 'admin-ip', windowMs: 60 * 1000, max: 240, keyGenerator: (req) => `ip:${ipKey(clientIp(req))}`,
});
app.use('/api/users', deadline, adminIpLimit, userRoutes);
app.use('/api/cloudinary', deadline, cloudinaryRoutes);
app.use('/api/products', deadline, productRoutes);
app.use('/api/sizes', deadline, sizeRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/withdrawals', deadline, withdrawalRoutes);
app.use('/api/terms', deadline, termsRoutes);
app.use('/api/cart', deadline, cartRoutes);
app.use('/api/contact', deadline, contactRoutes);
app.use('/api/shipping', deadline, shippingRoutes);
app.use('/api/admin/insights', deadline, adminIpLimit, insightsRoutes);

// Ruta base
app.get('/', (req, res) => {
  res.json({
    message: 'API MVC con Node.js y PostgreSQL/Supabase',
    version: '1.0.0'
  });
});

// Ruta de health check. Queda fuera del rate limit y del bulkhead a propósito:
// tiene que responder incluso con el servidor saturado, que es justo cuando más
// se necesita leer estas métricas.
app.get('/health', (req, res) => {
  const base = { status: 'OK', uptimeSeconds: Math.round(process.uptime()) };
  // El detalle interno (pool, bulkhead, cachés) no es público en producción: ver healthAccess.
  if (!canSeeHealthDetail(req)) return res.json(base);
  return res.json({
    ...base,
    db: getPoolStats(),
    concurrency: concurrencyStats(),
    rateLimit: rateLimitStats(),
    caches: cacheStats(),
    mercadopago: { circuit: mercadopago.circuitState() },
    requests: metricsSnapshot(),
  });
});

// Readiness: a diferencia de /health (el proceso está vivo), comprueba que la base
// responde por el pool. Pensado para un monitor externo con alertas; el Health Check
// de la plataforma debería seguir apuntando a /health, porque reiniciar el proceso
// no arregla una caída de la base y solo generaría un bucle de reinicios.
app.get('/ready', async (req, res) => {
  const readiness = await getReadiness();
  const status = readiness.ready ? 200 : 503;
  const base = { status: readiness.ready ? 'READY' : 'NOT_READY' };
  if (!canSeeHealthDetail(req)) return res.status(status).json(base);
  return res.status(status).json({ ...base, database: readiness.database, pool: readiness.pool });
});

// Manejo de rutas no encontradas
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: 'Ruta no encontrada'
  });
});

// Manejo de errores global
app.use((err, req, res, _next) => {
  // Body inválido o más grande que el límite: es un 4xx del cliente, no un 500.
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ success: false, code: 'PAYLOAD_TOO_LARGE', message: 'La solicitud es demasiado grande' });
  }
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ success: false, code: 'INVALID_JSON', message: 'El cuerpo de la solicitud no es JSON válido' });
  }

  logger.error('unhandled_error', { method: req.method, path: pathWithoutQuery(req), error: err.message });
  res.status(500).json({
    success: false,
    message: process.env.NODE_ENV === 'production'
      ? 'Error interno del servidor'
      : err.message
  });
});

const PORT = process.env.PORT || 3000;
const ORDER_SWEEP_INTERVAL_MS = 60 * 1000;
const SHUTDOWN_GRACE_MS = 10 * 1000;

// Se completa en `registerShutdown`; hasta que el servidor arranca no hay nada que cerrar en orden.
let gracefulShutdown = null;

process.on('unhandledRejection', (reason) => {
  recordProcessEvent('unhandledRejection');
  logger.error('unhandled_rejection', { error: reason instanceof Error ? reason.message : String(reason) });
});

// Una excepción síncrona sin capturar deja el proceso en un estado desconocido:
// se loguea (con stack, solo a logs) y se sale ordenadamente para que la plataforma
// lo reinicie, en vez de seguir sirviendo tráfico con estado corrupto.
process.on('uncaughtException', (error) => {
  recordProcessEvent('uncaughtException');
  logger.error('uncaught_exception', { error: error.message, stack: error.stack });
  if (gracefulShutdown) gracefulShutdown('uncaughtException', 1);
  else process.exit(1);
});

/**
 * Apagado ordenado: la plataforma manda SIGTERM en cada deploy. Sin esto, las
 * requests en vuelo (incluida una compra a medio confirmar) se cortan de golpe.
 */
const registerShutdown = (server, sweepTimer) => {
  let shuttingDown = false;

  const shutdown = async (signal, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutdown_started', { signal });

    clearInterval(sweepTimer);
    // Red de seguridad: si algo queda colgado, no bloquear el deploy para siempre.
    const forceExit = setTimeout(() => {
      logger.error('shutdown_forced', { afterMs: SHUTDOWN_GRACE_MS });
      process.exit(1);
    }, SHUTDOWN_GRACE_MS);
    forceExit.unref();

    server.close(async () => {
      try {
        await closeDB();
        logger.info('shutdown_completed', { signal });
        process.exit(exitCode);
      } catch (error) {
        logger.error('shutdown_error', { error: error.message });
        process.exit(1);
      }
    });
  };

  gracefulShutdown = shutdown;
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
};

// Iniciar servidor solo después de conectar a BD
(async () => {
  try {
    // Conectar a PostgreSQL/Supabase
    await connectDB();
    await warnIfPaymentMigrationMissing();

    const server = app.listen(PORT, () => {
      logger.info('server_started', { port: PORT, env: process.env.NODE_ENV || 'development' });
    });

    // Debe ser mayor al keep-alive del proxy de la plataforma (típicamente 60 s) para evitar
    // ECONNRESET esporádicos cuando el proxy reusa una conexión que Node cerró.
    server.keepAliveTimeout = 65 * 1000;
    server.headersTimeout = 70 * 1000;
    // Una request que no termina en 30 s ocupa recursos sin dar valor.
    server.requestTimeout = 30 * 1000;

    if (!mercadopago.isWebhookSecretConfigured()) {
      const acceptsUnsigned = process.env.NODE_ENV !== 'production' || process.env.MP_WEBHOOK_ALLOW_UNSIGNED === 'true';
      logger.warn('mp_webhook_unsigned', {
        reason: acceptsUnsigned
          ? 'MP_WEBHOOK_SECRET no configurada: el webhook se acepta sin verificar firma'
          : 'MP_WEBHOOK_SECRET no configurada: el webhook rechaza todo con 401',
        phase: 'startup',
      });
    }

    // Expira órdenes pendientes vencidas (MP 15 min, transferencia 5 h)
    const sweepTimer = setInterval(expireStaleOrders, ORDER_SWEEP_INTERVAL_MS);
    expireStaleOrders();

    registerShutdown(server, sweepTimer);
  } catch (error) {
    logger.error('server_start_failed', { error: error.message });
    process.exit(1);
  }
})();
