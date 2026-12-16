# 📋 Registro de Cambios - Migración MongoDB → PostgreSQL/Supabase

## [Unreleased]

### Added
- `POST /api/orders/transfer-status` (con login): `{ orderIds }` → `status` `pending` / `paid` / `closed` y `expiresInSeconds` de un pedido propio por transferencia. Solo lectura; una orden ajena responde `closed`. El checkout lo usa para no mostrar "Pedido creado" de una venta que el admin canceló o confirmó, o que venció.
- `GET /api/admin/insights/deliveries-to-coordinate` (solo admin): ventas pagadas con envío `coordinar` sin despachar, con WhatsApp, localidad y dirección del comprador; acción de fila `contact-whatsapp`.
- Método de envío `coordinar` ("Coordinar con el vendedor", costo 0 en la web: se arregla y paga aparte). Exige `delivery { phone, locality, address?, notes? }` validado en el borde y lo guarda en `ventas.delivery_*`. Requiere el script SQL `2026-12-08_ventas_delivery_contact.sql` antes del deploy.
- `POST /api/orders/nudge` devuelve `expiresInSeconds`: segundos hasta que el sweep libere la reserva de la transferencia (mismo vencimiento de 5 h; `null` si no queda nada pendiente o con `abandonado`).
- `GET /api/withdrawals/mine` (con login): arrepentimientos del usuario por el email verificado del token, con código, estado, fechas y compras vinculadas. No devuelve nota interna, marca de revisión ni el texto libre. Límite 30/min.

### Removed
- Correo Argentino: `correo` ya no es un método de envío válido (400 `INVALID_SHIPPING` aunque se mande directo a la API) y se quitó `GET /api/shipping` (cotización por código postal), que solo servía para Correo. Las ventas viejas con `correo` no cambian.

### Fixed (auditoría juez 2026-12-05)
- N-001: volver de Mercado Pago sin pagar libera de verdad la reserva. `POST /api/orders/mp-cancel` acepta `{ orderIds, purchaseRef }` (uuids; al menos uno) además del array suelto, busca por `mp_external_reference` cuando llega la referencia de la compra y responde `outcome: 'not_found'` si no encuentra ventas del usuario (antes "liberaba" nada y el stock quedaba retenido 15 min).
- S-001: `/api/auth/login` y `/api/auth/refresh` responden 503 `AUTH_UNAVAILABLE` con `Retry-After` si Supabase Auth falla (429/5xx/timeout) en vez de 401; solo una contraseña incorrecta suma al bloqueo por intentos.
- S-002: el refresh con un token de formato imposible limpia la cookie y responde 401 sin consultar a Supabase; la cookie se borra con las mismas opciones con que se creó; nuevo límite de 10 refresh por minuto por cookie.
- N-005/S-006: `PUT /api/cart` recorta a 20 las unidades de una línea (antes rechazaba todo el carrito) y rechaza con 400 humano un carrito de más de 128 KB (antes 500 contra el CHECK de la tabla); parser propio de 160 KB para `/api/cart`.
- N-010: "Pedidos de hoy" cuenta por `order_number` y los productos borrados ya no se funden en una sola fila del asistente.
- N-011: `limit`/`offset` negativos en usuarios dan 400 en vez de 500; `:id` se valida como uuid (400 `INVALID_ID`); solo el usuario principal puede degradar o borrar a otro admin.
- N-012: el código de arrepentimiento no se trunca después del 9999 y se reinicia cada año (script SQL `2026-12-05_withdrawal_code_per_year.sql`).
- N-016: lecturas públicas de productos con columnas explícitas (`PUBLIC_PRODUCT_COLUMNS`) en vez de `SELECT *`.
- N-017: el chequeo de esquema al arrancar revisa todas las columnas que usa el código en `ventas` y `productos` y nombra el script SQL que falta; `01_schema_public.sql` documenta el orden de los scripts.

### Security (auditoría juez 2026-12-05)
- S-003: `POST /api/terms/registration` solo guarda la aceptación si la cuenta se creó hace menos de 30 minutos y todavía no tiene constancia de esa versión (antes permitía registrar aceptaciones a nombre de cualquier email).
- S-005: tope de 30 tokens rechazados por minuto por IP en `authMiddleware`; pasado el tope responde 429 `TOO_MANY_INVALID_TOKENS` sin consultar a Supabase (en rutas públicas sigue como anónimo).
- Panel admin: límite adicional de 240 req/min por IP en `/api/users` y `/api/admin/insights`.
- N-002: `contact_messages` deja de ser escribible/legible con la anon key (script SQL `2026-12-05_contact_messages_backend_only.sql`, aplicar después de desplegar el front).
- Dependencias: `npm audit fix` (lockfile); `npm audit --omit=dev` en 0. Quedan 2 moderadas solo de desarrollo (`minimatch` vía `nodemon`).

### Changed (auditoría juez 2026-12-05)
- N-014: `boundedInt` en un solo módulo (`utils/boundedInt.js`); test de contrato que ata las ventanas de 15 min (MP), 5 h (transferencia), 24 h (retención) y el tope de 20 por línea entre front y back.
- N-007: `productos.stock` pasa a NOT NULL DEFAULT 0 (script SQL `2026-12-05_productos_stock_not_null.sql`).
- N-018: función `reorder_product_card_options` para reordenar las opciones de las cards en una sola transacción (script SQL `2026-12-05_reorder_product_card_options_rpc.sql`).

### Added
- Carrito guardado por cuenta: `GET /api/cart` y `PUT /api/cart` (solo con sesión, 60 req/min) sobre la tabla nueva `public.carts`. **Aplicar antes del deploy el script SQL `db/migrations/2026-11-14_create_carts.sql`.**

### Changed
- Pool y carriles (H-01): el carril `read` baja a 6 slots (antes `DB_POOL_MAX`), `auth` a 3, `admin` a 3, `checkout` a 4 y `webhook` a 3; `read`+`auth`+`admin` comparten un presupuesto de conexiones (`BULKHEAD_GENERAL_MAX`, por defecto `DB_POOL_MAX - BULKHEAD_CRITICAL_DB_RESERVE(5)` = 7) para que checkout, órdenes locales y webhook siempre encuentren conexión. `Product.findCatalogPage` y `findAdminPage` corren sus consultas en serie (un slot = una conexión a la vez). `/health` suma el carril `general`.
- Catálogo cacheado (H-04): las reservas, liberaciones, expiraciones y pagos ya NO vacían la caché del catálogo; solo la vacían un cambio del admin (alta, edición, borrado) o un movimiento de stock que agota o revive un producto o un talle. El stock numérico visible puede atrasarse hasta `CACHE_TTL_PRODUCTS_SECONDS` (20 s). Los facets del catálogo se cachean por categoría (60 s) y las consultas sin resultados van a una caché corta aparte; las cachés del catálogo son LRU con tope.
- Autenticación (H-06/S-04): la caché de sesiones sube de 1000 a 5000 entradas (LRU) y hay caché negativa de 45 s por hash de token para los que Supabase rechaza con un 4xx. Un 5xx/429/timeout de Supabase deja de tomarse por "token inválido": responde 503 `AUTH_UNAVAILABLE` (o sigue anónimo en rutas públicas) y no se cachea. Tokens vacíos, con espacios o caracteres de control se descartan sin consultar.
- `GET /api/products/catalog`: límite propio de 120 req/min por IP (además del general de 600) y `offset` máximo 2400 (antes 10000). `Cache-Control` sin `stale-while-revalidate` en `/catalog` (`max-age=10`) y en `GET /api/products/:id` (`max-age=5`); `GET /api/products` queda en `max-age=10, stale-while-revalidate=30`. Peor caso de atraso del stock en pantalla: ≈ 30 s en el catálogo y ≈ 25 s en el detalle.
- Rate limit (S-10/S-08): el store tiene tope duro de 20 000 claves (descarta la más antigua; barrido forzado como mucho 1 por segundo), las IPv6 se agrupan por /64 y el log `rate_limit_blocked` lleva `keyKind` y `keyHash` en vez de la clave (IP/usuario).
- Webhook de Mercado Pago: `MP_WEBHOOK_ALLOW_UNSIGNED=true` permite, de forma provisoria y explícita, aceptar el webhook sin firma en producción mientras no esté `MP_WEBHOOK_SECRET` (quitarla al cargar el secreto).
- Webhook de Mercado Pago (S-12/H-08): sin `MP_WEBHOOK_SECRET` y con `NODE_ENV=production` responde 401 `WEBHOOK_NOT_CONFIGURED` (alerta `mp_webhook_secret_missing` una vez por proceso); fuera de producción sigue permisivo con warning. Con secreto, la firma debe tener un `ts` de a lo sumo 5 minutos (en segundos o ms). **Hay que configurar `MP_WEBHOOK_SECRET` en producción o el webhook deja de procesar pagos** (siguen confirmándose por `mp-confirm` y el sweep).
- Carriles (H-05): `POST /api/orders/transfer` y `/api/orders/nudge` (no llaman a Mercado Pago) pasan al carril nuevo `local` (2 slots, cola de 50, `BULKHEAD_LOCAL_*`); crear la preferencia de MP espera 5 s como máximo (antes 8 s) y el circuito de MP también se abre tras 5 respuestas lentas (≥ 3 s) seguidas.
- Checkout (`transfer` y `mp-preference`): el body se valida en el borde con Zod strict (`schemas/checkoutSchema.js`) ANTES de tomar locks de producto. Tipos reales (strings, enteros, números finitos), tope de 50 ítems y de 100 unidades de `unitsConfig` por línea, claves desconocidas rechazadas. Mismo formato de error: 400 `VALIDATION_ERROR` `{ success, code, message, details[] }`; el método de envío desconocido sigue siendo 400 `INVALID_SHIPPING`. `termsVersion` y cualquier clave ajena en el body ahora se rechazan en vez de ignorarse.
- `server.js`: el rate limit global de `/api` corre antes de los parsers de body, y se quitó el parser `urlencoded` (ningún cliente lo usa; el webhook de Mercado Pago manda JSON).
- Dependencias: `body-parser` 1.20.9, `qs` 6.16.2 y `zod` ^4.6.6 (4.6.7) por advisories de DoS; `npm audit --omit=dev` queda en 0.
- Productos: regla de publicación en `POST`/`PUT /api/products`. Un producto `active` (o sin `status`) tiene que tener categoría, foto, color y talle con stock > 0; si no, responde 400 `PRODUCT_INCOMPLETE` (con el dato que falta en `details[0].field`) y no escribe nada. `inactive` funciona como borrador (solo nombre y precio). Se valida la fila resultante dentro de la transacción, así que también cubre updates parciales. Antes un activo sin stock se aceptaba.

### Added
- Productos: `variants[].imagesByOption` (fotos por color) en la variante `Color`, validado en el borde (solo https de `res.cloudinary.com`, ≤ 10 fotos por color, ≤ 100 colores, claves existentes en `options`) y normalizado; sin columna ni script SQL nuevo.
- Cancelar una compra de Mercado Pago (`mp-cancel`, `/:id/cancel`) expira la preferencia en MP (`PUT /checkout/preferences/{id}`, S-06) cuando ya no queda ninguna venta pendiente de esa preferencia; no bloquea ni afecta la cancelación si MP falla (`mp_preference_expire_failed`). No se pudo validar contra Mercado Pago real.
- Productos: `GET /api/products/catalog` (público, solo activos, 600 req/min, caché de 10 s): el catálogo de la tienda filtra, ordena y pagina en el servidor. Query estricto (400 `VALIDATION_ERROR`): `category`, `size` y `color` repetibles (OR dentro de cada uno), `sort` (`newest` por defecto, `price_asc`, `price_desc`, `name_asc`, `name_desc`; el precio es el que ve y paga el cliente, con descuento aplicado), `offset` (máx 10000) y `limit` (24, máx 48). Responde `{ items, hasMore, facets: { sizes, colors } }` con las 13 columnas que ya leía el front; los facets salen del conjunto filtrado solo por categoría. Un talle cuenta si tiene stock; un color si algún talle con stock lo ofrece. `GET /api/products` y `GET /api/products/:id` no cambian.
- Productos: `GET /api/products/admin/list` (solo admin, sin caché, 120 req/min): filtros en el servidor para la pantalla Admin → Productos. Query params `q` (nombre, substring sin distinguir mayúsculas), `category`, `status` (`active`/`inactive`), `stock` (`in_stock`/`low_stock`/`out_of_stock`), `sort` (`name|price|stock|category` + `_asc|_desc`), `page` (1) y `limit` (5, máx 50). Responde `{ items, total, page, limit, totalPages, facets: { categories } }`; validación estricta (400 `VALIDATION_ERROR`). `GET /api/products` y `GET /api/products/:id` no cambian.
- Checkout por transferencia (`POST /api/orders/transfer`): se cobra el `transfer_price` del producto cuando está cargado (o el precio vigente si es menor). Mercado Pago sigue cobrando el precio de lista. Deja de ser un precio solo informativo.
- `mp-preference` y `transfer` comparan el `totalPrice` que vio el comprador con el que calcula el servidor: si difieren (comparación exacta al centavo) responden 409 `PRICE_CHANGED` (con `expectedTotal`) y no queda ninguna venta.

### Fixed
- `POST /api/orders/mp-confirm` (S-07): ya no salda pagos de compras ajenas; si alguna venta del pago no es del usuario ni este es admin responde 403 `FORBIDDEN` (IDOR).
- `controllers/insightsController.js`: el error de las consultas del asistente va al logger estructurado (`insights_query_failed`) en vez de `console.error`, y la respuesta de error lleva `code: 'INSIGHT_FAILED'`.
- Precio con descuento porcentual redondeado a centavos en el servidor (igual que el front): `unit_price` y el monto enviado a Mercado Pago ya no llevan fracciones de centavo.
- Idempotencia del checkout respaldada por la base: `ventas.idempotency_key` (`<key>:<huella>:<índice>`, índice único por usuario) es la fuente de verdad; la caché en memoria es solo un atajo. Un reintento con la misma `Idempotency-Key` reenvía la orden pendiente sin descontar stock de nuevo (también tras un reinicio y ante requests simultáneas), y tras una orden cancelada o vencida crea un intento nuevo en vez de devolver el `init_point` viejo. Si la orden ya se pagó responde 409 `CHECKOUT_ATTEMPT_CLOSED`; si la preferencia de MP aún se está armando, 409 `CHECKOUT_IN_PROGRESS`. Si Mercado Pago falla, la key se libera para poder reintentar. Requiere la columna `ventas.idempotency_key` (`db/migrations/2026-10-06_idempotency_key.sql`) cuando el cliente manda el header.
- Tope de reservas pendientes por usuario atómico: la reserva toma `pg_advisory_xact_lock` por usuario antes de contar, así N requests paralelas ya no lo sobrepasan (60 unidades / 30 líneas).

### Added
- Productos: `sizeGuide` deja de ser `z.any()` y se valida con `schemas/sizeGuideSchema.js`: campos opcionales nuevos `unit` (`cm`/`mm`), `measurementBasis` (`body`/`garment`), `notes` (hasta 8 de 300 caracteres), `fitReferenceMode` (`custom`/`hidden`) y `fitReference` (estricto: altura entera 100–230, talles, calce, notas e `image` solo https). Columnas y filas se aceptan igual que antes (passthrough): las guías guardadas no se rechazan. Sin script SQL (es JSONB).
- Productos: campo opcional `transferPrice` (columna `productos.transfer_price`) en `POST`/`PUT /api/products`: precio informativo "con transferencia" que se muestra en el detalle del producto; `PUT` con `transferPrice: null` lo borra. No cambia el importe del checkout (sigue saliendo de `price`). Requiere correr `db/migrations/2026-10-30_add_transfer_price_to_productos.sql` ANTES de desplegar (ya aplicado en producción; `init-db` también crea la columna).
- Productos: un sello de `cardOptions` que mencione la transferencia ("transferencia", "transf.", "transf"; no "transformá") responde 400 en `POST`/`PUT /api/products`: el precio con transferencia sale solo de `transferPrice`. Script SQL `db/migrations/2026-10-30_move_transfer_badge_to_transfer_price.sql` (aplicado en producción el 2026-10-30; en otro entorno, correr primero su bloque DIAGNÓSTICO y después el script, ANTES de desplegar back y front): pasa a `transfer_price` los montos de los sellos "$X con transferencia" ya cargados, quita esos sellos (también los globales) y agrega el CHECK `product_card_options_label_no_transfer_check`.
- El mail de constancia del arrepentimiento toma el "Qué sigue" y el plazo de reintegro de `site_content` (clave `withdrawal_followup`, máx. 8 pasos de 300 caracteres). Sin texto publicado, o si falla la lectura, usa el de siempre; `WITHDRAWAL_REFUND_TERM` queda como respaldo del plazo.
- Aceptación de Términos por cuenta y versión: `GET /api/terms/status` (versión vigente y si la cuenta la aceptó), `POST /api/terms/accept` (constancia de una cuenta que ya existía o de una versión nueva; solo se acepta la vigente, si no 409 `TERMS_VERSION_OUTDATED`) y `POST /api/terms/registration` (público, con rate limit por IP: constancia con IP de quien tildó los términos al registrarse; siempre 204 y solo evidencia). La versión vigente sale de `site_content` clave `legal_terms` (que edita el admin) y, si no hay, de `DEFAULT_TERMS_VERSION`. La aceptación de la cuenta también vale si la versión viaja en `user_metadata.terms_version` (la manda el registro).
- Los checkouts (`mp-preference` y `transfer`) NO exigen haber aceptado los Términos (decisión posterior: se aceptan solo al crear la cuenta; ya no existe el 409 `TERMS_NOT_ACCEPTED` en el checkout). Si la cuenta ya había aceptado la versión vigente, la compra deja constancia; si no, se crea igual sin constancia. La versión que se guarda en `terms_acceptances` (con usuario, email, N° de pedido, IP y `context`) la fija el servidor; `termsVersion` del body ya no se usa.
- Mail de constancia del Botón de Arrepentimiento (`services/mailer.js`, nodemailer sobre SMTP): al registrar una solicitud se le escribe al cliente con su código `ARR-…` y se avisa a la casilla del local (`MAIL_NOTIFY_TO`, por defecto `MAIL_USER`). Sin `MAIL_USER`/`MAIL_PASS` no se envía nada; un fallo de mail se loguea y no afecta la respuesta. Variables nuevas: `MAIL_HOST`, `MAIL_PORT`, `MAIL_USER`, `MAIL_PASS`, `MAIL_FROM`, `MAIL_NOTIFY_TO`.
- Número de pedido por compra (`ventas.order_number`, desde 1001, compartido por todas las líneas de un checkout): los checkouts lo devuelven como `order_number` y `GET /api/orders/user` lo incluye en cada fila (`null` en filas sin número). Requiere correr `db/migrations/2026-10-27_order_number_and_withdrawal_requests.sql` ANTES de desplegar (PENDIENTE de aplicar).
- Botón de Arrepentimiento: `POST /api/withdrawals` (público, sin login, con rate limit por IP y por email) registra la solicitud y devuelve un código `ARR-AAAA-NNNN`; `GET /api/withdrawals` y `PATCH /api/withdrawals/:id` (admin) la gestionan. Sin compra coincidente se guarda igual, marcada para revisión.
- Talles: campo opcional `garment` (prenda, 1-30 caracteres) en `GET/POST/PUT /api/sizes`; la unicidad pasa a tipo + prenda + nombre (409 `SIZE_DUPLICATE`). Requiere correr `db/migrations/2026-10-26_add_garment_to_talles.sql` (PENDIENTE de aplicar).
- Catálogo de talles: `GET /api/sizes` (público, cacheable 30 s), `POST /api/sizes` y `PUT /api/sizes/:id` (admin; los talles se desactivan con `active`, no se borran). Errores `SIZE_DUPLICATE` (409) y `SIZE_NOT_FOUND` (404). Requiere correr `db/migrations/2026-10-26_create_talles_catalog.sql` (PENDIENTE de aplicar).
- Productos: `variants[].optionMeta` opcional en las variantes de talle (`global` con `sizeId` del catálogo o `custom` con medidas propias). Un `sizeId` inexistente responde 400 `SIZE_NOT_FOUND`; `variants` ahora se valida con un schema laxo en vez de `z.any` y `sizeGuide` queda como legado de solo lectura.

### Changed
- `GET /api/products` y `GET /api/products/:id`: `Cache-Control` baja de `max-age=30, stale-while-revalidate=90` a `max-age=10, stale-while-revalidate=30`, para que un cambio del admin (precio, stock) se vea en segundos.
- `POST /api/withdrawals`: `orderNumber` sigue siendo opcional y se suman `purchaseDate` (YYYY-MM-DD, no futura) y `purchaseAmount` (positivo), también opcionales. La compra se busca por email + pedido/fecha (±1 día, hora argentina); si no hay coincidencia exacta se vinculan las compras del email y la solicitud queda marcada para revisión. Requiere `db/migrations/2026-10-28_terms_acceptance_and_withdrawal_search_fields.sql` (PENDIENTE de aplicar).
- Mail de constancia del arrepentimiento: ahora incluye fecha y hora de recepción, cómo sigue la devolución, medio de reintegro y, si se define `WITHDRAWAL_REFUND_TERM`, el plazo; responde a la casilla del local (`replyTo`).
- Talles: `variants[].optionMeta` queda como campo opcional sin uso del frontend (el backend lo sigue aceptando y validando); el catálogo de talles (`/api/sizes`) se usará desde la guía de talles del producto (`size_guide`, con `columnSources` opcional que el backend no valida). `sizeGuide` se guarda y se devuelve como cualquier otro campo del producto.

### Removed
- Método de envío `moto`: ya no existe en el checkout (se rechaza con 400 `INVALID_SHIPPING`, como cualquier valor desconocido), en el cálculo de costos ni en las validaciones. Las ventas históricas con `shipping_method = 'moto'` no se tocan ni se filtran.
- `User.findByEmail`: método sin llamadores (la búsqueda por email vive en Supabase Auth).

### Fixed
- `DOCUMENTACION_BACKEND.md` §11 decía que no existían endpoints `/api/auth/*`; ahora describe el contrato real.

### Added
- Scripts SQL (aplicados el 2026-10-24) de la auditoría de rendimiento: `2026-10-24_trigram_search_indexes.sql` (índices `pg_trgm` para las búsquedas ILIKE de productos y ventas), `2026-10-24_audit_log_index_and_retention.sql` (índices de `audit_log`, `old_data`/`new_data` solo con columnas vigiladas en UPDATE y función `purge_audit_log(retention)` sin agendar) y `2026-10-24_rls_initplan_and_duplicate_checks.sql` (policies con `(SELECT auth.uid())` y baja del CHECK redundante `ventas_payment_status_domain`).
- Productos: campo `cardOptions` (columna `productos.card_options`, jsonb) con sellos propios de la card por producto; `null` usa las opciones globales y `[]` no muestra sellos. Requiere correr `db/migrations/2026-10-23_add_card_options_to_productos.sql`.
- Observabilidad: toda respuesta lleva `X-Request-Id` (también en cada línea de log de esa request); `GET /health` (con token) expone p50/p95/p99 por ruta, el estado de cada carril del bulkhead y del circuito de Mercado Pago; se loguean las requests lentas (`SLOW_REQUEST_MS`) y las 5xx.
- `GET /ready`: readiness real (`SELECT 1` con plazo de 2 s, memorizado 3 s) para un monitor externo; `/health` sigue siendo liveness.
- Mercado Pago: circuit breaker (5 caídas seguidas abren 30 s). Con el circuito abierto `mp-preference` responde `502 MP_UNAVAILABLE` antes de reservar stock; las lecturas a MP se reintentan una vez con backoff y jitter ante fallas rápidas.
- `proxy_diagnostic`: al arrancar se loguean (con la IP enmascarada) los saltos de `X-Forwarded-For` para verificar que `trust proxy = 1` es correcto detrás de la plataforma.
- `qa/k6/`: scripts de carga (catálogo con perfiles smoke / load / stress / spike / soak, y carrera por la última unidad). No ejecutados todavía.

### Security
- **Rate limit por IP real (A5)**: en Render el log `proxy_diagnostic` mostró 3 saltos en `X-Forwarded-For` (Cloudflare + proxies internos) con `trust proxy = 1`, así que `req.ip` era una IP interna `10.x` y todos los usuarios compartían el mismo cupo de rate limit. Nueva variable `TRUST_PROXY_HOPS` (1 a 5, default 1: sin cambios hasta configurarla); en Render va `3`.
- Usuarios (SEC-N10, 2da parte): `PUT /api/users/:id` valida el nombre con `utils/userValidation.js` (2 a 60 caracteres, solo letras, espacios, apóstrofes, puntos y guiones) en vez de solo `<= 100`; `login` rechaza contraseñas de más de 128 caracteres (400). Script `db/migrations/2026-10-25_signup_input_validation.sql` (PENDIENTE de aplicar): `handle_new_user` rechaza el alta si el nombre o el celular no cumplen las mismas reglas. La contraseña no se puede validar ahí: su política se configura en el panel de Supabase.
- Auth (ABU-001): `forgot-password` y `resend-confirmation` validaban el email con un regex de backtracking cuadrático y sin tope de largo: un solo POST sin autenticar con ~250 kB bloqueaba el event loop cerca de un minuto (toda la tienda, webhook incluido). Ahora `utils/emailValidation.js` acota a 254 caracteres y usa un patrón lineal; `login` también rechaza emails de más de 254 (400).
- Auth: `/api/auth/*` parsea el body con tope de 8 kB (antes 256 kB, igual que el resto de la API); un body mayor responde 413.
- Auth (A1): todas las llamadas del backend a Supabase Auth (login, refresh, logout, reenvío, recuperación) tienen timeout de 5 s. Si Auth no responde, la API contesta 503 `AUTH_UNAVAILABLE` con `Retry-After: 2` (el refresh no borra la cookie) en vez de retener un slot del bulkhead hasta saturar toda la API.
- Cloudinary (A3): todas las llamadas (borrado de imágenes, listado, carpetas, uso) comparten `utils/cloudinaryHttp.js`, con plazo total de 8 s y tope de 5 MB de respuesta (antes sin timeout y acumulando la respuesta entera en memoria). Un fallo responde 502 `CLOUDINARY_ERROR`.
- Rate limit en memoria (ABU-002): `loginBruteforce` y `emailActionLimiter` usan `utils/boundedStore.js` (tope de entradas + purga periódica). `emailActionLimiter` nunca purgaba y crecía con cada email distinto.
- Bulkheads por carril (A2): lecturas, auth, checkout, admin y webhook de Mercado Pago tienen cada uno su cupo y su cola; el webhook ya no compite con el catálogo. Variables `BULKHEAD_<CARRIL>_MAX` / `_QUEUE`.
- Tokens (ABU-006): un access token de más de 4096 caracteres o un JWT ya vencido se descarta sin consultar a Supabase Auth.
- Catálogo (ABU-007): `offset` acotado a 10000 y los ids inexistentes se recuerdan en una caché aparte, para que un scraper no expulse las páginas reales de la caché.
- Proceso (M10): `uncaughtException` se loguea y cierra el proceso de forma ordenada (código 1); `unhandledRejection` se cuenta en las métricas.
- Timeout global (B1): `middleware/requestDeadline.js` responde 503 `REQUEST_TIMEOUT` si un handler no contesta en 25 s. No aplica a `/api/orders` (un 503 mientras la reserva o el pago terminan en segundo plano confundiría al cliente; ahí rigen los timeouts de DB y Mercado Pago).
- Checkout (SEC-N01): tope de **unidades por línea** (`MAX_QUANTITY_PER_LINE`, default 20; 400) y de **unidades pendientes por usuario** (`MAX_PENDING_UNITS_PER_USER`, default 60; 429 `TOO_MANY_PENDING_ORDERS`). El tope por líneas solo permitía reservar el stock completo de 30 productos con una cuenta.
- Rate limit por usuario (SEC-N02): `POST /api/orders/transfer|mp-preference` (8/min) y `mp-confirm|mp-cancel|/:id/cancel` (20/min) cuentan por cuenta además de por IP (el límite por IP se evaluaba antes de autenticar).
- Mercado Pago (SEC-N03): un pago `approved` con devolución parcial (`transaction_amount_refunded` > 0) se marca `review_reason = refunded` para el admin; antes solo se detectaban `refunded`/`charged_back` totales.
- Logs (SEC-N04): rate limit, load shedding y errores no guardan la query string de la URL (`/api/orders/user?email=...` dejaba el email del cliente en los logs de la plataforma).
- `GET /health` (SEC-N05): en producción solo devuelve `{ status, uptimeSeconds }`; el detalle (pool, bulkhead, cachés) exige `HEALTH_DETAIL_TOKEN` + header `x-health-token`. En desarrollo sigue completo.
- Admin (SEC-N06): `adminMiddleware` ya no devuelve `error.message` al cliente; `ADMIN_REQUIRE_MFA=true` (opt-in, apagado por defecto) exige sesión `aal2` en las rutas admin. No activar hasta tener el enrolamiento TOTP en el panel.
- Auditoría (SEC-N07): las escrituras admin del backend (productos, perfiles, transferencias, nudge) fijan `app.actor` en su transacción (`utils/transaction.js`). El script SQL `db/migrations/2026-10-16_audit_actor.sql` (ya aplicado en Supabase) hace que el trigger de `audit_log` lo lea; `actor` se completa una vez desplegado este backend.
- Sweep (SEC-N08): el lote de vencidas excluye las compras consultadas hace menos de 5 min; las retenidas ya no dejan sin evaluar a las más nuevas.
- Checkout: un producto inactivo ya no se puede comprar llamando a la API con su id (409 `PRODUCT_UNAVAILABLE`); antes solo se ocultaba del catálogo.
- Checkout: tope de líneas pendientes de pago por usuario (`MAX_PENDING_LINES_PER_USER`, default 30; 429 `TOO_MANY_PENDING_ORDERS`) para que una cuenta no retenga el stock del catálogo.
- Checkout: `buyerName` se acota a 120 caracteres y el email a 254; `unitsConfig` se valida contra las variantes reales del producto y se guarda saneado (antes se guardaba cualquier JSON del cliente).
- Mercado Pago: `mp-confirm` y el webhook exigen `paymentId` numérico (el webhook lo comprueba después de la firma) y saldar un pago exige moneda ARS (otra moneda queda como `amount_mismatch` para revisión).
- Auth: `POST /api/auth/logout` revoca la sesión en Supabase aunque el access token haya vencido (renueva con la cookie de refresh); antes el refresh token seguía vivo.
- Auth: `POST /api/users/login` comparte el contador de rate limit con `/api/auth/login` (antes alternar endpoints duplicaba los intentos por IP).
- Base de datos: `DB_SSL_CA` opcional valida el certificado TLS del servidor; sin ella se mantiene el comportamiento anterior.
- Base de datos: script SQL de endurecimiento `db/migrations/2026-10-13_security_hardening.sql` (aplicado el 2026-10-16): `search_path` fijo en funciones `SECURITY DEFINER`, `productos` solo con escritura directa de `featured`, CHECK de dominio en `ventas`/`productos`, tope de largo en `contact_messages` y tabla `audit_log` con triggers.
- Dependencias: `npm audit fix` (`proxy-addr`, que permitía falsear la IP y eludir rate limit y bloqueo de login; `compression`; `qs`/`body-parser`/`express`). Dependencias de producción: 0 vulnerabilidades; quedan 3 avisos de `nodemon` (solo desarrollo).
- Auth: `POST /api/auth/login|refresh|logout` rechazan con 403 un `Origin` fuera de la allowlist de CORS (defensa CSRF de la cookie del refresh token, que es `SameSite=None`).
- Auth: login fallido registra `auth_login_failed_credentials` (código de Supabase, sin PII).

### Removed
- Endpoints públicos sin consumidor en el front: `POST /api/users/login` (duplicaba a `POST /api/auth/login`), `GET /api/users/signup-status/:email` y `POST /api/users/signup-ratelimit` (cualquiera podía escribir emails arbitrarios en un Map sin purga). Responden 404. `middleware/signupTracker.js` eliminado.

### Changed
- **Contrato** `PUT /api/products/:id`: `expectedUpdatedAt` es obligatorio cuando el body trae `stock` o `variants` (400 `VALIDATION_ERROR` si falta). El front del admin ya lo enviaba siempre; sin esto, una edición sin él podía pisar el descuento de una compra concurrente.
- Stock (H-07): script SQL `db/migrations/2026-10-23_stock_trigger_fail_loud.sql` (aplicado el 2026-10-23) deja versionado `decrement_stock_on_sale()` y quita el `GREATEST(…, 0)`: una venta que sobrevendería falla con el CHECK `stock >= 0` en vez de pasar en silencio.
- Checkout (H-15): la reserva de stock espera como máximo `RESERVE_LOCK_TIMEOUT_MS` (3000) por el lock del producto; vencido responde `503 ORDER_BUSY` en vez de hacer cola hasta el `statement_timeout`.
- Logs: un 503 de degradación controlada (carril saturado, Auth o MP caídos, plazo vencido) ya no se loguea además como `request_failed` de nivel error; cada causa se loguea donde ocurre y el 503 sigue contando en las métricas.
- Base de datos: los logs de conexión usan el logger estructurado y ya no incluyen host ni usuario; los reintentos de arranque pasan de 3 a 5 con backoff exponencial y jitter (2 s, 4 s, 8 s, 10 s).
- `GET /health`: `concurrency` pasa de un único objeto a un objeto por carril (`concurrency.read`, `.auth`, `.checkout`, `.admin`, `.webhook`).
- Auth: `login`, `forgot-password` y `resend-confirmation` aceptan `captchaToken` y lo reenvían a Supabase (`gotrue_meta_security`). El login responde `EMAIL_NOT_CONFIRMED` (401) y `CAPTCHA_FAILED` (400); ninguno de los dos cuenta como intento fallido de contraseña.
- Productos: `POST`/`PUT /api/products` aceptan y persisten `originalPrice` (columna `original_price`); `price` sigue siendo el precio final cobrado y un original que no supere al precio se descarta. `PUT` con `originalPrice: null` lo borra. Script SQL `2026-10-07_add_original_price_to_productos.sql` (idempotente); `init-db` también crea la columna.
- Productos: `GET /api/products` y `/:id` solo devuelven productos activos al público; un admin con token válido ve también los inactivos (caché separada por audiencia, `Vary: Authorization`).
- Auth: una falla de infraestructura al validar el token (timeout de Supabase Auth, BD) responde 503 `AUTH_UNAVAILABLE` con `Retry-After: 2` en vez de 401; un token inválido sigue siendo 401.
- Checkout: el dueño de una orden se resuelve por `user_id` (filas históricas sin `user_id`, por email) en "Mis compras", cancelación y nudge.
- Webhook de Mercado Pago: con `MP_WEBHOOK_SECRET` la firma es obligatoria (401 si falta o es inválida, también para notificaciones que no son de pago); sin secreto se acepta y se loguea `mp_webhook_unsigned` al arrancar y por request. Solo invalida el catálogo si marcó órdenes.
- Login: `email`/`password` deben ser strings (400 en otro caso) y el rastreo de fuerza bruta se purga periódicamente con tope de 10000 cuentas.
- Auth: timeout de 3 s al verificar el token contra Supabase para no agotar el bulkhead si Auth se degrada.
- Login: el perfil se busca por el id devuelto por Supabase en lugar de `LOWER(email)`.
- Insights: el corte de "hoy" usa rango sobre `created_at` para aprovechar el índice de ventas pagadas.
- `GET /api/orders/user` (`Order.findPurchasesByEmail`, antes `findPaidByEmail`) devuelve también las transferencias con `origin='wa_confirmado'` (comprobante avisado) aunque sigan `pendiente`, `cancelado` o `expirado`, además de las `pagado`.
- **`external_reference` de MP es un id de compra** (uuid por carrito guardado en `ventas.mp_external_reference` en la misma transacción de reserva) en vez de la lista de ids de venta: carritos grandes ya no superan los 256 caracteres de MP. Los pagos viejos con lista de ids se siguen resolviendo.
- La preferencia de MP **excluye medios diferidos** (`ticket`, `atm`) y el tope de retención de stock por pago en curso baja de 72 h a **24 h**; `in_mediation` ya no retiene stock.
- Errores del checkout con **`code` estable** (`OUT_OF_STOCK`, `SIZE_OUT_OF_STOCK`, `SIZE_UNAVAILABLE`, `SIZE_REQUIRED`, `INVALID_VARIANT`, `INVALID_PRODUCT_ID`, `PRODUCT_UNAVAILABLE`) + `productId`/`size`; todas las respuestas de error de órdenes llevan `{ success:false, code, message }`.
- Nombre, imagen y `unitsConfig` de cada venta (y del ítem de MP) salen de `productos`, no del body; `unitsConfig` se valida contra las variantes reales y se guarda saneado (`[]` sin variantes).
- El email del comprador de la venta y de la huella de idempotencia es el de la sesión (`req.user.email`).
- `markPaidByIds` / `mp-confirm` devuelven las ventas **realmente** pasadas a `pagado` (`orders_paid` = 0 si ya estaban pagadas).
- Pago tardío sobre un producto borrado o con stock NULL queda `oversold = true`.
- Ids de orden validados como uuid en el borde (`400 INVALID_ORDER_ID` / `INVALID_ORDER_IDS`) y comparados como `uuid` en SQL; ids de producto no numéricos → `400 INVALID_PRODUCT_ID` (antes 404).
- Sweep de pendientes vencidas: rotación de consultas a MP (una compra retenida se reconsulta cada ≥5 min), 4 consultas en paralelo con tope configurable (`ORDER_SWEEP_MAX_MP_LOOKUPS`), try/catch por compra y transferencias en paso independiente.
- `orderController.js` (943 líneas) dividido en controllers de checkout, cancelación y transferencias + `services/` (checkout, reserva, cancelación MP, transferencias, sweep, conciliación); `models/Order.js` dividido con `models/OrderPayment.js`; `productController` usa `models/Product.js`.

### Fixed
- **Borrar un producto ahora borra su imagen en Cloudinary** (H-CLD-DESTROY): `utils/cloudinaryDestroy.js` llamaba a un endpoint inexistente (404) y el asset quedaba huérfano. Ahora usa `DELETE /resources/image/upload` y exige que Cloudinary responda `deleted`. No se borra si otro producto, `carousel_images` o `site_content` referencian el mismo `public_id`.
- **Conexiones del pool**: `/:id/cancel` ya no retiene una conexión mientras consulta a MP; ningún handler de órdenes hace `pool.connect()` fuera de try/catch y un ROLLBACK fallido descarta la conexión rota (`utils/transaction.js`).
- **Deadlocks**: la reserva bloquea productos en orden de id; cancelación, expiración (CTE con `ORDER BY id FOR UPDATE`) y pago bloquean ventas por id y productos en orden ascendente.
- Un `settle` con monto distinto, monto no numérico o que no marcó nada ya no cuenta como pagado en el sweep.
- Borrar un producto con ventas `pendiente` → `409 PRODUCT_HAS_PENDING_ORDERS`; la imagen de Cloudinary se borra recién después de borrar el producto.
- **Stock por talle**: `reserveOrders` ahora valida y descuenta `productos.variants[].stockByOption`
  con la fila bloqueada (antes solo se controlaba el total: un talle agotado se seguía vendiendo).
  Cancelar, expirar o liberar una orden devuelve el stock al talle de cada unidad. Talle agotado →
  `409`; unidad sin talle → `400`. Lógica pura en `utils/variantStock.js` con tests en `qa/unit/`.
- **Pago tardío sin stock**: `markPaidByIds` ya no re-descuenta con `GREATEST(stock - n, 0)`; si no hay
  unidades deja la venta `pagado` con `oversold = true` y loguea `oversold_late_payment`.
- **El sweep y `POST /:id/cancel` ya no liberan stock a ciegas**: consultan a MP los pagos de la
  compra (`external_reference`); con un pago aprobado lo saldan y con uno en curso retienen la
  reserva (tope 72 h). Nuevo `services/staleOrderSweep.js` y `utils/paymentReconciliation.js`.

### Added
- Tests de la 2.ª pasada de seguridad: `test/security-pass2.test.js` (24 tests con dobles) y `test/integration/real-db.test.js` (16 tests contra un PostgreSQL local real: última unidad concurrente, stock por talle, deadlocks, pagos, pago tardío, auditoría con actor). El de integración se saltea salvo que se defina `LIA_TEST_DB_PORT` y solo corre contra `127.0.0.1` / base `lia_test`.
- Variables nuevas (todas opcionales, en `.env.example`): `MAX_PENDING_UNITS_PER_USER`, `MAX_QUANTITY_PER_LINE`, `HEALTH_DETAIL_TOKEN`, `ADMIN_REQUIRE_MFA`.
- Tests de seguridad automatizados con `node:test` (`npm test`, sin dependencias nuevas): control de acceso, IDOR, webhook de Mercado Pago, precios del servidor, CORS/CSRF, cookies de sesión y rate limit. Corren con la base, Supabase y Mercado Pago simulados. `npm test` corre también los tests unitarios de `qa/unit/`.
- `MP_WEBHOOK_SECRET` documentada (vacía) en `.env.example`.
- **Tabla `admin_preferences`** (script SQL `db/migrations/2026-10-04_add_admin_preferences.sql`):
  preferencias por admin (hoy, `variants_tutorial_dismissed`) para que "No volver a mostrar"
  del tutorial de Variantes sobreviva al logout. RLS: cada admin lee/escribe solo su fila
  (`is_admin`). Pendiente de aplicar en Supabase.
- `carousel_images.navbar_color` (hex `#rrggbb` o NULL): color del texto del menú sobre ese slide del carrusel. Migración `db/migrations/2026-10-16_add_navbar_color_to_carousel_images.sql` (aditiva e idempotente; **aplicar antes de publicar el front**). NULL conserva el comportamiento anterior (color global de Config. del sitio).
- `carousel_images.kind` (`image` | `banner`) y `carousel_images.design` (jsonb, tope 32 KB) para los banners editables del carrusel. Migración `db/migrations/2026-10-15_add_carousel_banner_slides.sql` (aditiva e idempotente; **aplicar antes de publicar el front**: sin ella el front sigue mostrando imágenes pero no puede guardar banners).
- `POST /api/orders/mp-cancel { orderIds }`: cancela las compras MP de un carrito con una consulta a MP por compra y responde `outcome` `released` / `held` / `paid`.
- `PATCH /api/orders/:id/confirm-late-transfer` (admin): confirma una transferencia `expirado`, re-descuenta stock y responde `{ oversold }`.
- `ventas.review_reason` (`amount_mismatch` / `duplicate_payment` / `refunded` / `charged_back`): el backend marca las ventas que requieren revisión del admin; el webhook detecta reembolsos y contracargos. Migración `db/migrations/2026-10-14_add_review_reason_to_ventas.sql` (**aplicar antes de desplegar**; el chequeo de arranque la incluye).
- Conciliación de compras MP cerradas (`services/closedOrderReconciliation.js`): cada 15 min salda pagos aprobados de ventas `expirado`/`cancelado` de las últimas 48 h (log `closed_order_reconciled`).
- `PUT /api/products/:id` acepta `expectedUpdatedAt` (control optimista atómico) → `409 PRODUCT_CHANGED` si el producto cambió; sin `stock` en el body no se toca la columna `stock`.
- Tests unitarios nuevos en `qa/unit/` (reglas de checkout, variantes, preferencia MP, transacciones, rotación, liquidación y cancelación).
- Conciliación de pagos MP: el backend guarda `mp_preference_id`, `mp_external_reference` y
  `mp_payment_id` en `ventas` y loguea `duplicate_approved_payment` si llega otro pago aprobado.
  Migración `db/migrations/2026-10-13_payment_reconciliation_and_schema_hardening.sql` (también agrega
  `oversold`, CHECK de `payment_status`/`payment_method`/`dispatch_status`, el permiso de UPDATE por
  columna de `ventas` y `search_path` fijo en `decrement_stock_on_sale`). **Aplicarla antes de
  desplegar**: al arrancar, el backend loguea `missing_migration` si faltan las columnas.
- **Idempotencia real en `POST /api/orders/mp-preference` y `/transfer`** (header
  `Idempotency-Key`, nuevo `utils/idempotency.js`): reintentar con la misma key y el mismo
  carrito devuelve la respuesta original en vez de crear otro juego de ventas (y descontar
  stock dos veces); la misma key con otro carrito responde `422 IDEMPOTENCY_KEY_REUSED`; una
  key con formato inválido, `400 IDEMPOTENCY_KEY_INVALID`. Solo se recuerdan respuestas `201`
  (10 min, por usuario y tipo de pago): un 409 o 502 se puede reintentar con la misma key.
  Sin header, el comportamiento es el de antes (single-flight por carrito). CORS permite `Idempotency-Key`.
- **Persistencia de la idempotencia** (script SQL `db/migrations/2026-10-08_add_idempotency_keys.sql`,
  `models/IdempotencyKey.js`): la respuesta exitosa se guarda en `public.idempotency_keys`
  (RLS sin policies) además de en memoria, así el replay sobrevive a reinicios/sleep de Render.
  Si la tabla no existe todavía, el checkout sigue andando con idempotencia en memoria y se
  loguea `idempotency_read_failed` / `idempotency_write_failed`. El sweep de órdenes borra las
  claves de más de 24 h.
- **`ventas.user_id`** (script SQL `db/migrations/2026-09-18_add_user_id_to_ventas.sql`):
  FK real a `auth.users` para identificar al comprador de cada venta, además del
  `buyer_email`/`buyer_name` en texto que ya existía (se conservan como snapshot
  histórico). Se completa desde el checkout autenticado (`orderController.reserveOrders`)
  y tiene backfill de filas históricas por match de email. Antes, "Mis compras" y
  cualquier agregación por cliente dependían solo del email, que se pierde si el
  usuario lo cambia.
- **Timestamps de estado en `ventas`** (script SQL
  `db/migrations/2026-09-18_add_status_timestamps_to_ventas.sql`): `paid_at`,
  `cancelled_at`, `dispatched_at`, completados por el trigger
  `trg_set_ventas_status_timestamps` en cada cambio de `payment_status`/`dispatch_status`
  (cubre tanto los cambios del backend como los que hace el panel admin directo contra
  Supabase). Antes solo existía `created_at`, así que no se podía medir tiempo hasta el
  pago ni hasta el despacho de una orden ya cerrada.
- **Tabla `product_card_options`** (script SQL
  `db/migrations/2026-09-18_add_product_card_options.sql`): guarda los
  "sellos" configurables desde el Admin que se muestran en las cards de
  producto de los listados del front (Mercado Pago, cuotas, envío gratis,
  etc.) — label, ícono, orden y activo/inactivo. RLS: lectura pública
  (anon + authenticated), escritura (insert/update/delete) solo admin vía
  `is_admin()`, mismo patrón que `carousel_images`. El front la consume
  directo con la anon key (Supabase), sin pasar por la API Express.
- **Endpoints de sesión con refresh token en cookie httpOnly**: nuevo
  `controllers/authController.js` + `routes/authRoutes.js`, montados en
  `/api/auth` (`login`, `refresh`, `logout`). El refresh token de Supabase ya
  no vuelve al frontend: queda en una cookie `httpOnly` (`sb_refresh_token`,
  `Secure` + `SameSite=None` en producción, scope `/api/auth`), y el frontend
  solo recibe el access token en el body para guardarlo en memoria (nunca en
  `localStorage`). Mitiga robo persistente de sesión vía XSS. La cookie tiene
  una ventana deslizante de **2 horas de inactividad** (se resetea en cada
  login/refresh; antes, con el token en `localStorage`, la sesión no vencía
  nunca salvo que se borrara el storage del navegador). Reusa el mismo rate
  limit + bloqueo por fuerza bruta que el login histórico
  (`middleware/loginBruteforce.js`). Requiere la nueva dependencia
  `cookie-parser`.
- **Modo de compra restringida (allowlist de compradores)**: nueva columna
  `profiles.purchase_allowed_exclusive` (migración
  `db/migrations/2026-09-12_add_purchase_allowed_exclusive_to_profiles.sql`).
  El admin puede marcar a uno o varios usuarios como "comprador habilitado"
  desde `PUT /api/users/:id`. Mientras exista al menos un perfil marcado, el
  sistema entra en modo restringido: `POST /api/orders/transfer` y
  `POST /api/orders/mp-preference` responden `403 PURCHASES_DISABLED` a
  cualquier usuario no marcado (`User.getPurchasePermission`,
  `orderController.blockIfPurchaseNotAllowed`). Al desmarcar al último
  usuario, la compra vuelve a estar habilitada para todos automáticamente.
- **Límite de 3 intentos cada 24hs para reenviar confirmación de email y pedir
  reset de contraseña**: nuevos `POST /api/auth/resend-confirmation` y
  `POST /api/auth/forgot-password` (`middleware/emailActionLimiter.js`, mismo
  patrón que `loginBruteforce.js`). El frontend ya no llama a
  `supabase.auth.resend` / `resetPasswordForEmail` directo desde el navegador
  (se podía eludir cualquier límite limpiando `localStorage`); ahora pasa por
  el backend, que cuenta el intento y corta al 4° pedido devolviendo `429` con
  `retryAfterSeconds`.

### Fixed
- **CORS bloqueaba el checkout (`Failed to fetch` al pagar con Mercado Pago)**: el front envía
  el header `Idempotency-Key` y `config/cors.js` no lo incluía en `allowedHeaders`, así que el
  preflight de `POST /api/orders/mp-preference` (y de transferencia) fallaba en el navegador.
- **`Order.insertPending` guardaba `payment_method`/`payment_status` invertidos**:
  desde el commit que agregó `user_id` (2026-09-18) la lista de columnas del
  `INSERT` quedó desalineada con la lista de `VALUES` — cada orden nueva
  quedaba con `payment_method = 'pendiente'` (el literal que debía ir en
  `payment_status`) y `payment_status = 'mp'`/`'transfer'` (el método real).
  Efecto grave: el barrido de expiración (`Order.expireStale`) filtra por
  `payment_method = 'mp' AND payment_status = 'pendiente'`, así que nunca
  encontraba estas órdenes y **jamás les devolvía el stock reservado** al
  abandonarse o expirar. Corregido el orden de `VALUES` en
  `models/Order.js`. Las órdenes generadas entre el 18/09 y este fix que ya
  llegaron a `pagado`/`cancelado`/`expirado` quedan con `payment_method`
  incorrecto de forma irreversible (dato solo informativo, no afecta monto ni
  stock); las que seguían `pendiente` se repararon a mano en producción con un
  `UPDATE` puntual.

- **Admin principal ("owner") podía perder el rol admin, y no había forma de
  proteger ninguna cuenta**: nueva columna `profiles.is_owner` (migración
  `db/migrations/2026-09-12_add_is_owner_to_profiles.sql`), asignada al admin
  más antiguo existente. `User.findByIdAndUpdate` rechaza sacarle el rol admin
  al owner y `User.findByIdAndDelete` rechaza eliminarlo, sin importar quién
  esté logueado (antes el único chequeo era "no te saques el rol a vos
  mismo", que no protegía ninguna cuenta en particular). El panel de
  Usuarios (`admin/pages/Users`) deshabilita esos botones para el owner.

### Changed
- **La huella de idempotencia del backend ahora incluye nombre y email del comprador** (antes
  solo items, envío, costo y total), alineada con la del frontend: un cambio de datos del
  comprador es otra compra con otra key, y reusar una key con otro comprador da `422`.
- **`GET /api/orders/user` deja de hacer `SELECT *`**: `Order.findPaidByEmail`
  ahora lista columnas explícitas. Sin cambio de comportamiento visible; evita
  que una columna interna nueva se exponga a "Mis compras" sin decisión
  explícita.
- **Producto "Activo" con stock 0 ya no bloquea el guardado**: `createProduct` y
  `updateProduct` (`controllers/productController.js`) dejan de responder `400`
  cuando el estado es `active` y el stock (simple o agregado de variantes) es 0.
  Es un estado válido ahora: el producto se guarda y se muestra en la tienda
  marcado "Sin stock" (no comprable). La confirmación explícita del usuario
  vive en el frontend (`ProductModal`); el backend ya no necesita la
  revalidación porque no hay nada inválido que impedir.

### Fixed
- **RLS de `productos` exponía inactivos a cualquiera con la anon key**: la policy
  `"Allow public read"` era `USING (true)`, así que el ocultamiento de productos
  `inactive` dependía solo del filtro `.eq('status','active')` del frontend —
  cualquiera podía leerlos igual llamando directo a la API REST de Supabase con
  la anon key (pública, va en el bundle). Nueva migración
  `db/migrations/2026-09-15_restrict_productos_public_read.sql`: reemplaza esa
  policy por `status = 'active' OR public.is_admin()`. No afecta al panel admin
  (el backend lee como `postgres`, sin RLS).
- **`qa/concurrency-stock-test.js` sin guard de entorno**: el script usa el mismo
  `.env` que el servidor productivo (no hay DB de test separada en el proyecto)
  y crea/borra filas reales de `productos`/`ventas`. Ahora exige
  `ALLOW_QA_AGAINST_THIS_DB=1` explícito antes de correr, para que un `.env` mal
  apuntado no compita por conexiones del pool con tráfico real. El producto de
  prueba además se crea `inactive` en vez de `active`, para que quede invisible
  en el catálogo público si el proceso muere antes del cleanup del `finally`
  (hallazgos H-001/H-002 de la auditoría de esta sesión).
- **Llamadas a Mercado Pago sin timeout**: `mpRequest` (`createPreference`/`getPayment`)
  usaba `fetch` sin límite propio — si la API de MP se colgaba, el request de
  Express quedaba esperando indefinidamente en vez de fallar hacia el manejo de
  error ya existente. Se agregó `AbortSignal.timeout(8000)`; el timeout se
  distingue con `error.code = 'MP_TIMEOUT'` y se loguea como tal (en vez de como
  error genérico) en `createMpPreference` (dispara la compensación que ya
  cancelaba/devolvía stock), `confirmMpPayment` y `mpWebhook` (responde 500 para
  que MP reintente, como ya hacía con cualquier otro error). No se agregaron
  reintentos propios: distinguir un timeout antes vs. después de que MP procesó
  la operación requiere diseño aparte. Verificado que `AbortSignal.timeout`
  aborta con `TimeoutError` a los ~2000ms configurados contra un host que no
  responde, y que las suites de concurrencia (stock + HTTP) siguen en verde.

### Added
- **`qa/concurrency-stock-test.js`**: prueba real de concurrencia de stock. Llama
  `reserveOrders` (la transacción `BEGIN → SELECT FOR UPDATE → validación → COMMIT`
  que usan `/api/orders/transfer` y `/api/orders/mp-preference`) en paralelo contra
  un producto descartable con stock=1, sin pasar por HTTP/auth/dedupe. Verifica
  1 éxito + N-1 rechazos con 409, stock final 0, 1 sola venta creada y sin
  conexiones colgadas en el pool, repitiendo la corrida para confirmar
  consistencia. Ejecutado con 10 compras concurrentes × 5 corridas (el máximo
  seguro dado el límite de 12 conexiones del pooler de Supabase, ver hallazgo en
  Riesgos abajo): las 5 pasaron.
- **`db/migrations/2026-08-18_add_stock_check_constraint.sql`**: `CHECK (stock >= 0)`
  en `productos` como segunda barrera de integridad (defensa en profundidad), sin
  tocar el mecanismo de lock existente. Aplicada en la base actual; también sumada
  al schema de `db/migracion-nueva-cuenta/01_schema_public.sql` para que no se
  pierda cuando se migre a la cuenta nueva de Supabase.
- **Workflow de GitHub Actions `.github/workflows/supabase-keepalive.yml`**: pinguea cada 3
  días una tabla pública no crítica (`categories`) del proyecto Supabase **nuevo** (una vez
  creado) vía PostgREST, para evitar que el plan free lo pause por 7 días de inactividad
  mientras se termina de configurar la migración. Requiere 2 secrets de GitHub
  (`SUPABASE_KEEPALIVE_URL`, `SUPABASE_KEEPALIVE_ANON_KEY`) que se cargan recién cuando el
  proyecto nuevo exista — sin ellos, falla en rojo a propósito en vez de en silencio. El
  proyecto viejo no lo necesita mientras siga recibiendo tráfico real del sitio.
- **Script de backup para migración a nueva cuenta de Supabase** (ver
  `docs/flows/flow-migracion-supabase.md`): introspección directa de catálogos de
  Postgres (`pg_class`, `pg_constraint`, `pg_trigger`, `pg_proc`, `pg_policies`,
  `information_schema.role_table_grants`, `pg_publication_tables`) para generar
  DDL fiel al estado real de la base (no a las migraciones versionadas, que ya
  tenían drift conocido). Genera schema completo (10 tablas, 6 funciones, 4
  triggers en `public` + trigger `on_auth_user_created` en `auth.users`, RLS,
  GRANTs, suscripción a Realtime) y datos (104 filas), excluyendo `profiles` por
  decisión explícita de no migrar usuarios de Supabase Auth.
- Hallazgo durante el backup: tabla `ventas_archivadas` y columnas/tablas de un
  sistema de auth propio ya reemplazado por Supabase Auth (`profiles.password_hash`,
  `profiles.email_confirmed_at`, `email_tokens`, `refresh_tokens`) — vacías, sin
  uso activo, no documentadas en `DOCUMENTACION_BACKEND.md`.

### Fixed
- **Bug en el script de backup — restauración de `productos`/`contact_messages`
  fallaba**: sus columnas `id` son `GENERATED ALWAYS AS IDENTITY`, que rechaza un
  `INSERT` con id explícito salvo `OVERRIDING SYSTEM VALUE`. Se agregó esa
  cláusula más el resync de la secuencia (`setval` a `MAX(id)`) después de
  cargar los datos, para que los próximos inserts sin id explícito no colisionen.
- **GRANTs por rol (`anon`/`authenticated`/`service_role`) no se estaban
  replicando** en el dump de estructura — sin ellos, RLS igual bloquea todo
  porque el rol ni siquiera tiene permiso de tabla. Se agregó la extracción vía
  `information_schema.role_table_grants` por tabla.
- **Suscripción de `site_content` a Supabase Realtime no se capturaba** — se
  hubiera perdido en silencio en la cuenta nueva. Se agregó la detección vía
  `pg_publication_tables` y el `ALTER PUBLICATION supabase_realtime ADD TABLE`
  correspondiente al dump de estructura.
- **Auditoría del runbook de migración (agente `data-analyst`, solo lectura)**
  detectó y se corrigió en `docs/flows/flow-migracion-supabase.md`: faltaba
  congelar escrituras del sitio entre la toma del backup y el corte de tráfico
  (riesgo real de pérdida de ventas/registros generados en ese lapso); el paso
  de `npm run init-db` post-restore se describía con más alcance del real
  (solo cubre RLS básico de `profiles` y columnas de `productos`, no las 9
  tablas restantes); faltaba plan de rollback ante un restore fallido a mitad
  de camino y un paso de verificación de conteos de filas contra
  `00_REPORTE.md`. También se corrigió que el fix de Realtime afecta al
  banner del header (`TopNavBar.tsx`), no al panel admin de Temas/Tipografía.
- **Debate `data-analyst` ↔ `po-tecnico` sobre qué datos migrar, con confirmación
  del usuario**: se determinó que la base actual no tiene datos de producción
  real (ventas, usuarios y 7 de 8 productos son pruebas del equipo). El seed de
  datos para la cuenta nueva se redujo de 104 filas / 9 tablas a 25 filas / 2
  tablas (`categories`, `site_content` — `02_data_seed.sql`). Un producto
  ("Polera", $50.000, acoplado al carrusel activo del home) tenía evidencia
  técnica fuerte de ser catálogo real; el usuario confirmó que también es de
  prueba y se descartó igual. `docs/flows/flow-migracion-supabase.md`
  reescrito para reflejar la decisión final.

### Added
- **Manejo de concurrencia y carga en toda la API** (ver
  `docs/flows/flow-concurrencia-carga.md`, casos QA `TC-180`–`TC-193`):
  - **Control de concurrencia (bulkhead + cola)**: como máximo
    `MAX_CONCURRENT_REQUESTS` handlers tocan la base a la vez; el excedente
    espera en una cola acotada y, si se llena, recibe **503 `SERVER_BUSY` con
    `Retry-After`** en lugar de degradarse en timeouts.
  - **Caché en memoria con TTL y single-flight** para catálogo, detalle de
    producto y analítica admin: N lecturas simultáneas iguales ejecutan una sola
    query. Se invalida automáticamente ante cualquier cambio de producto o stock
    (alta/edición/baja, reserva, cancelación, pago tardío, sweep de expiración).
  - **Caché de verificación de token** (`CACHE_TTL_AUTH_SECONDS`, 30 s): evita un
    round trip HTTPS a Supabase Auth + una query a `profiles` en cada request
    autenticada. Sólo se cachean verificaciones exitosas.
  - **Rate limiting por endpoint** (ventana deslizante) con `429`,
    `Retry-After` y headers `X-RateLimit-*`: login 10/min, checkout 12/min,
    insights 60/min, catálogo 600/min, más un techo global de 1200/min.
  - **Caché HTTP**: `Cache-Control` + `ETag` en endpoints públicos (catálogo,
    envío, config de Cloudinary) → revalidaciones responden **304 sin cuerpo**.
    `no-store` explícito en órdenes, usuarios, insights y Cloudinary admin.
  - **Compresión gzip** de las respuestas (nueva dependencia `compression`).
  - **Paginación** en `GET /api/orders/user` (`limit`/`offset`/`total`/`hasMore`,
    default 200, máx. 500) y tope de 50 ítems por compra.
  - **Apagado ordenado** ante `SIGTERM`/`SIGINT`: deja de aceptar, drena las
    requests en vuelo y cierra el pool (evita cortar compras en cada deploy).
  - **`GET /health` con métricas** de pool, bulkhead, rate limit y cachés; queda
    fuera del rate limit y del bulkhead para poder diagnosticar bajo saturación.
  - Timeouts de servidor (`keepAlive` 65 s, `requestTimeout` 30 s) y de base
    (`statement_timeout` / `query_timeout` 10 s), y límite de body de 256 kb con
    respuestas tipadas `413 PAYLOAD_TOO_LARGE` / `400 INVALID_JSON`.
- **Índices de soporte** en `db/migrations/2026-08-08_add_performance_indexes.sql`
  para las consultas calientes de `ventas` y `productos` (idempotentes).
- `qa/load-test.js`: nueva SUITE 7 que verifica caché HTTP, 304, compresión,
  rate limit y métricas de `/health`.

### Changed
- `DB_POOL_MAX` baja de 20 a **12**: el pooler de Supabase en modo sesión limita
  el proyecto a 15 clientes y devolvía `EMAXCONNSESSION` bajo carga (36 errores
  reproducidos con 800 requests concurrentes; con 12 el mismo escenario da 0).
  Todo el tuning del pool pasa a ser configurable por entorno.
- `POST /api/orders/mp-preference`: la llamada a Mercado Pago sale **fuera** de
  la transacción, que ahora es corta (reservar stock → COMMIT → llamar a MP). Si
  MP falla, se compensa cancelando las reservas y devolviendo el stock. El
  contrato y los estados observables no cambian; antes cada checkout retenía una
  conexión del pool durante todo el round trip externo.
- Creación de órdenes (MP y transferencia): las requests duplicadas del mismo
  usuario con el mismo carrito que llegan mientras la primera sigue en vuelo
  comparten esa ejecución, en vez de crear dos juegos de ventas y descontar
  stock dos veces (doble click en "Pagar").
- `GET /api/products`: el total viaja en la misma consulta (`COUNT(*) OVER()`),
  eliminando el segundo round trip por request, y la respuesta suma `hasMore`.
- Logs del servidor pasan a formato estructurado JSON en producción
  (`utils/logger.js`, nivel configurable con `LOG_LEVEL`).
- `authMiddleware`: "Usuario no encontrado en la base de datos" se unifica en
  "Token inválido o expirado" (no revela si el perfil existe).

### Security
- `userController` y `cloudinaryController` devolvían `error.message` crudo en
  sus respuestas de error (detalle de Postgres, de la API de Cloudinary, etc.).
  Ahora responden un mensaje genérico y el detalle va al log estructurado,
  igual que ya hacía `productController`.
- `middleware/authMiddleware.js`: se elimina `errorHandler`, código muerto (sin
  ninguna referencia) que además filtraba `err.stack`/`err.message` con una
  política distinta a la del error handler real de `server.js`.
- `POST/DELETE /api/cloudinary/folders` y `GET /api/cloudinary/folders`:
  el `path` de carpeta se saneaba con `encodeURIComponent` pero no rechazaba
  segmentos `..`, permitiendo escapar del namespace de carpetas esperado en
  Cloudinary. Ahora se valida cada segmento contra un allowlist de caracteres.
- `POST/PUT /api/products`: validación de borde con Zod
  (`schemas/productSchema.js` + `middleware/validateBody.js`) — tipos, rangos
  numéricos y longitudes máximas antes de tocar la base.
- Login (`POST /api/users/login`): bloqueo progresivo por email
  (`middleware/loginBruteforce.js`) además del rate limit por IP ya existente,
  para frenar fuerza bruta distribuida contra una misma cuenta.

### Fixed
- Los errores 500 de `productController` devolvían `error.message` crudo, lo que
  filtraba detalle de infraestructura al cliente (por ejemplo el `pool_size` de
  Supabase). Ahora responden `{ code: 'INTERNAL_ERROR' }` genérico y el detalle
  va al log.
- `middleware/concurrencyLimit.js`: un cliente que se desconectaba mientras su
  request esperaba en la cola dejaba el slot tomado (el evento `close` ya había
  ocurrido antes de registrar los listeners de liberación).
- `Bulkhead.stats()` pisaba la profundidad instantánea de la cola con el
  contador acumulado del mismo nombre; ahora son `queueLength` y `totalQueued`.
- `controllers/cloudinaryController.js`: se elimina el `console.log` que imprimía
  la firma generada para Cloudinary.
- `qa/load-test.js`: las suites 3 y 6 apuntaban a endpoints que este backend no
  expone (`/products/carousel`, `/site-content`) y usaban `?cp=` en vez de
  `?postalCode=`, por lo que reportaban 100% de error de forma permanente.
- `npm audit`: `body-parser` actualizado (advisory de DoS al deshabilitarse
  silenciosamente el límite de tamaño). Sin vulnerabilidades abiertas.
- `DOCUMENTACION_BACKEND.md` §8: la tabla de variables de entorno suma `SUPABASE_URL`,
  `SUPABASE_ANON_KEY`, `MP_ACCESS_TOKEN` y `MP_WEBHOOK_URL` (estaban en uso pero sin
  documentar) y aclara el comportamiento de CORS en desarrollo.
- `DOCUMENTACION_BACKEND.md` §9 "Cómo levantar el proyecto": Node 22.x, comandos completos,
  nota sobre el arranque bloqueante por conexión a BD y el sweep de órdenes, nuevas
  §9.1 (stack completo backend + frontend) y §9.2 (tabla de problemas frecuentes en local).
- **Endurecimiento de RLS y permisos en Supabase** (`db/migrations/2026-08-09_rls_hardening.sql`,
  **pendiente de aplicar**). Auditoría del catálogo de la base: `profiles` tenía **RLS desactivada**
  con `UPDATE` concedido a `anon`/`authenticated` → cualquiera con la anon key (que es pública)
  podía hacer `UPDATE profiles SET role='admin'` y tomar el panel completo. Misma exposición en
  `ventas_archivadas` (34 filas con PII de compradores), `contact_messages`, `site_content`,
  `carousel_images`, `email_tokens` y `refresh_tokens`. Además `TRUNCATE` —que **no** respeta
  RLS— estaba concedido en todas las tablas. La migración activa RLS, define políticas
  self/admin y revoca los privilegios de más, preservando los accesos que hoy usa el frontend.
- **`ventas`: se elimina la política `ventas_insert_public`** (`CHECK (true)`): permitía insertar
  ventas con la anon key y, vía el trigger `trg_decrement_stock`, vaciar el stock sin comprar.
  Las altas ya van por `POST /api/orders/transfer`.
- **Headers de seguridad en toda respuesta** (`middleware/securityHeaders.js`): CSP, `nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy`, `Cross-Origin-Resource-Policy` y HSTS bajo HTTPS.
  Sin dependencias nuevas: para una API que solo devuelve JSON, `helmet` aportaba seis cabeceras
  y una dependencia más.
- **Firma del webhook de Mercado Pago verificada** (HMAC-SHA256 sobre el manifest de MP, con
  `crypto.timingSafeEqual`) cuando `MP_WEBHOOK_SECRET` está definida; si falta, se mantiene el
  comportamiento anterior (revalidación del pago contra la API de MP).
- **`npm run audit`** agregado (`--audit-level=high`). Estado actual: 0 vulnerabilidades.
- **El precio de la compra ya no lo define el cliente** (BUG-001, crítico). `unitPrice`,
  `totalPrice` y `shippingCost` llegaban en el body y se persistían sin contrastarlos contra
  `productos`: cualquier usuario podía comprar por $1 manipulando el request. Ahora
  `reserveOrders` toma `price`/`discount`/`original_price` de la base en el mismo
  `SELECT … FOR UPDATE` que ya bloqueaba el stock y recalcula el importe server-side
  (misma regla que `getProductPricing` del frontend, incluidos descuentos y promociones).
  La preferencia de Mercado Pago se arma con esos precios, no con los del body.
- **Costo de envío validado contra la tarifa del servidor**: `local` = 0 y `correo` = `CORREO_COST`
  (importado de `shippingController`, fuente única); `moto` sigue siendo variable pero acotado.
  Un método de envío desconocido devuelve **400**.
- **Control de monto en la acreditación de pagos**: `mp-confirm` y el webhook comparan el
  `transaction_amount` de Mercado Pago contra la suma de las órdenes (± $1 de tolerancia por
  redondeo). Si no coincide, no se marca nada como pagado: `mp-confirm` responde **409** y
  ambos registran `mp_*_amount_mismatch`.
- **Ítems sin `productId` rechazados** en el checkout (**400**): sin producto identificable no hay
  precio verificable contra la base. Antes se aceptaban con el precio del body.
- **Credenciales de la BD eliminadas de la documentación**: `README.md`, `QUICKSTART.md` y
  `VERIFICATION_CHECKLIST.md` tenían el `DB_HOST` y la `DB_PASSWORD` reales en claro. ⚠️ Siguen
  en el historial de git de ambos remotos: **la password de la base debe rotarse**.
- **Documentación obsoleta eliminada**: `ARCHITECTURE.md`, `QUICKSTART.md`,
  `VERIFICATION_CHECKLIST.md` y `docs/SUPABASE_AUTH.md` describían la migración
  MongoDB → PostgreSQL y contradecían el estado real del código.
- `README.md` reescrito: entrada corta y verificada (áreas de la API, puesta en marcha, índice
  de documentación) en lugar de la guía de migración con credenciales.
- `DOCUMENTACION_BACKEND.md` §1, §2, §5, §6, §10 y §11 corregidos contra el código: la doc
  afirmaba que `authMiddleware` decodificaba el JWT sin verificar firma, que las rutas de
  usuarios eran públicas, que `login` no validaba password y que el backend no implementaba
  `/orders` ni `/shipping`. Nada de eso era cierto. Se documentaron los routers de órdenes,
  envíos, insights y el `/cloudinary/usage` faltante.
- `CLAUDE.md`: mismas correcciones sobre auth y contrato con el frontend.

### Added
- **Documentación del despliegue a producción** (`docs/flows/flow-despliegue-produccion.md`):
  cadena dominio → DNS → hosting → CORS, con diagrama, tabla de variables de entorno por
  panel, comandos de verificación y tabla de síntomas → causa → dónde se arregla.
- `.env.example` documenta que `FRONTEND_URL` acepta **varios orígenes separados por coma**
  y que en producción deben listarse todos los dominios del front. El código ya lo soportaba
  (`split(',')` en `config/cors.js`), pero el ejemplo mostraba una sola URL: quien desplegara
  a partir de él se quedaba sin CORS contra los dominios reales.
- **Analítica del asistente admin** (`/api/admin/insights/*`, solo-admin con
  `authMiddleware + adminMiddleware`, solo lectura): cinco endpoints que devuelven un
  envelope uniforme `{ success, insight }` con métricas, tabla y acción sugerida:
  - `GET /low-stock?threshold=` — productos **activos** por debajo del umbral (default 5,
    clamp 1–100). Los inactivos se excluyen: su stock bajo no es accionable para reposición.
  - `GET /sales-today` — facturación, pedidos y unidades pagadas del día (hora local AR).
  - `GET /pending-payment` — pedidos en estado `pendiente` (split MP / transferencia).
  - `GET /pending-pickups` — retiros en local por WhatsApp (`transfer` + `retiro_local`)
    pendientes de confirmar desde el momento del pedido, con antigüedad por fila.
  - `GET /top-products` — top de unidades vendidas (pagadas) del mes con facturación y
    comparación contra el mes anterior.
  - `GET /sales-growth` — productos con mayor crecimiento de unidades vs. mes anterior.
  - `GET /pickups-to-confirm` — retiros en local (`shipping_method = 'local'`) pagados,
    pendientes de confirmar la entrega (dispatch_status no entregado).
  - Capa nueva: `models/Insights.js` (queries parametrizadas) + `controllers/insightsController.js`.
- Validación server-side en `productController`: no se permite crear ni dejar un
  producto en estado `active` con stock 0 (devuelve **400**). En `create` se valida
  contra el `stock` del body; en `update` se resuelve el estado/stock objetivo contra
  la fila actual (cubre tanto activar como bajar stock a 0). Antes el controlador
  guardaba el `status` tal cual. El estado `inactive` sigue permitiendo stock 0.

### Fixed
- `package-lock.json` pasa a versionarse (estaba en `.gitignore`). Sin lockfile, cada build
  resolvía `pg: "^8.11.3"` a la última 8.x del día, así que producción instalaba algo
  distinto de lo probado en local y el deploy podía romperse sin cambios en el código.
  Con el lock presente el builder usa `npm ci` (instalación determinista); queda fijado
  `pg` 8.21.0.
- El contenedor de producción crasheaba al arrancar con `Cannot find module 'util/types'`.
  `engines.node` declaraba `>=14.0.0` y el builder resolvía el mínimo (Node 14 / npm 6),
  pero `pg` ^8.11.3 resuelve a una 8.x que requiere Node ≥16. Se fija `22.x` (misma major
  con la que se generó el `package-lock.json`) y se agrega `.nvmrc` para que el builder
  y el entorno local coincidan.
- `deleteProduct` ya no borra el asset de Cloudinary si **otro producto comparte el
  mismo `public_id`** (imagen reutilizada): antes, borrar un producto rompía la imagen
  del otro. Se consulta si algún otro producto referencia el `public_id` y, si es así,
  se saltea el borrado en Cloudinary (el producto igual se elimina de la base).
- **Módulo de órdenes** (`/api/orders/*`) que el frontend ya consumía y devolvía 404:
  - `POST /mp-preference` (auth): valida el pedido, reserva stock de forma atómica,
    registra ventas `pendiente` y crea la preferencia de Mercado Pago
    (`init_point` + `order_ids`, `external_reference` con los ids).
  - `POST /mp-confirm` (auth): verifica un pago contra la API de MP y marca las
    ventas como `pagado` (lo llama el front al volver de MP con `payment_id`).
  - `POST /mp-webhook` (público, server a server): notificaciones de pago de MP.
  - `GET /user?email=` (auth): compras pagadas del usuario; solo el dueño del
    email o un admin pueden consultarlas.
  - `POST /:id/cancel` (auth, idempotente): cancela una orden MP pendiente y
    devuelve el stock reservado.
  - `PATCH /:id/confirm-transfer` y `PATCH /:id/cancel-transfer` (admin):
    resuelven transferencias pendientes; al confirmar se descuenta stock.
- **Sweep de expiración** (cada 60 s): órdenes `pendiente` vencidas → `expirado`
  + devolución de stock (MP > 15 min, transferencias > 5 h). Ventanas alineadas
  con las que muestra el panel de Ventas del frontend.

  > **Modelo de stock (verificado contra la DB):** existe el trigger
  > `trg_decrement_stock` (AFTER INSERT en `ventas`) que descuenta stock al crear
  > cualquier venta. Por eso el backend NO descuenta stock al crear órdenes —
  > solo **valida disponibilidad** con la fila bloqueada (`SELECT … FOR UPDATE`)
  > antes de insertar, y **restaura** stock al cancelar/expirar. Si un pago se
  > acredita después de expirar, se vuelve a descontar.
- Endpoint `GET /api/shipping?postalCode=` que la página de producto ya consumía
  (devuelve `{ cost, days }` de Correo Argentino).
- Modelo `models/Order.js` (acceso a `ventas`/`productos` con transacciones) y
  cliente `utils/mercadopago.js`. Nueva variable de entorno: `MP_ACCESS_TOKEN`
  (opcional `MP_WEBHOOK_URL`); sin token, los endpoints MP responden 503 con
  mensaje claro.
- `User.findByEmail()` y `User.findByUserId()`: eran llamados por
  `loginUser` y `GET /api/users/auth/:userId` pero no existían en el modelo
  (TypeError en runtime).
- Endpoint `GET /api/cloudinary/usage`: expone el consumo de la cuenta de Cloudinary
  (recursos usados/límite) que el frontend ya consumía y devolvía 404.

### Changed
- CORS movido a `config/cors.js`. En desarrollo (`NODE_ENV !== 'production'`) se
  acepta cualquier origen local (`localhost`/`127.0.0.1` en cualquier puerto) para
  no romper cuando Vite cambia de puerto (5173 → 5174 → …). En producción se
  mantiene la allowlist estricta de `FRONTEND_URL`.
- Rutas `/api/cloudinary/*` ahora protegidas con `authMiddleware` + `adminMiddleware`
  (solo admin): `images`, `usage`, `folders` (GET/POST/DELETE), `delete`, `sign`.
  `/config` queda pública (solo expone `cloudName` + `apiKey`, datos no sensibles).
- `authMiddleware` ahora **verifica** el access token contra Supabase Auth
  (`GET /auth/v1/user`: valida firma, expiración y revocación) en lugar de solo
  decodificarlo. Requiere `SUPABASE_URL` y `SUPABASE_ANON_KEY` en el entorno.
- Rutas `/api/users/*` ahora protegidas con `authMiddleware` + `adminMiddleware`
  (solo admin): listar, ver por id, ver por auth-id, crear, actualizar, eliminar.
  Quedan públicas `signup-status`, `signup-ratelimit` y `login` (flujo pre-auth).

### Removed
- Logs de debug `[AUTH DEBUG]` en `authMiddleware` que exponían fragmentos del token.

### Fixed
- **`GET /api/cloudinary/usage` reportaba un "límite" engañoso:** `media_limit` caía
  al fallback `credits.limit` (los 25 créditos del plan free) y `media_count` era la
  cantidad de archivos, así que el front calculaba "96% del límite" comparando archivos
  contra créditos. Ahora `mapUsageResponse` devuelve el consumo real de créditos
  (`credits_used`, `credits_limit`, `credits_used_percent`) y `asset_count` como dato
  informativo aparte.
- **Checkout de Mercado Pago caía con 502 en entornos no-HTTPS (p. ej. localhost):**
  `buildPreferencePayload` enviaba siempre `auto_return: 'approved'`, pero MP
  rechaza ese campo con `400 "auto_return invalid. back_url.success must be
  defined"` cuando `back_urls.success` no es una URL pública (HTTPS) — el
  controller lo traducía a 502 y el flujo quedaba bloqueado por completo en local.
  Ahora `auto_return` solo se incluye cuando el origin del frontend es `https://`
  (producción); en HTTP/localhost se omite y la preferencia se crea igual. No
  cambia el comportamiento en producción (Vercel sirve HTTPS).
- **Las cuentas nuevas no generaban perfil:** el trigger `on_auth_user_created`
  (que crea la fila en `public.profiles`) no existía en la base, así que los
  registros nacían sin perfil (agravado al desactivar "Confirm email", porque ya
  no había un evento de confirmación posterior). Se recreó la función
  `handle_new_user` (ahora también guarda `name` desde el metadata del signup,
  con `ON CONFLICT DO NOTHING`) y el trigger `AFTER INSERT ON auth.users`. En
  `initDatabase.js` se aplican siempre (idempotente) para evitar drift repo↔base.
  Se backfillearon los perfiles faltantes de cuentas ya existentes.
- **Borrado de usuario dejaba la cuenta de auth viva:** `User.findByIdAndDelete`
  solo garantizaba el borrado del perfil; si el perfil ya no existía no llegaba a
  borrar `auth.users`, dejando el email "ocupado" (el signup fallaba con "ya
  registrado"). Ahora borra `auth.users` (fuente de verdad) y el perfil de forma
  defensiva, y funciona aunque el perfil ya no exista.
- **Panel de usuarios ocultaba cuentas sin perfil:** `User.findAll` listaba
  `FROM profiles`, por lo que una cuenta de `auth.users` sin perfil quedaba
  invisible e ingestionable desde el panel. Ahora lista `FROM auth.users` (LEFT
  JOIN a `profiles`) para mostrarlas y poder eliminarlas.
- `req.user` ahora incluye `email` (verificado por Supabase): lo usan las rutas
  de órdenes para validar que un usuario solo vea/cancele sus propias compras.
- `server.js` loguea promesas rechazadas sin manejar (`unhandledRejection`).
- `GET /api/cloudinary/images` ya no enmascara errores de Cloudinary como `200/success`:
  si Cloudinary responde con `{ error }` o sin `resources`, se propaga `502` para que
  el frontend muestre estado de error en vez de crashear.

### Security
- **Bypass de login cerrado:** `POST /api/users/login` devolvía éxito con cualquier
  contraseña si el email existía (la comparación estaba comentada). Ahora valida
  las credenciales contra Supabase Auth (`grant_type=password`) y la ruta quedó
  registrada en `userRoutes`.
- `.env.example` tenía la contraseña real de la base de datos commiteada; se
  reemplazó por un placeholder. **Rotar esa contraseña en Supabase** si el repo
  se compartió.
- Cierre de acceso anónimo a listado/borrado/firma de Cloudinary: antes cualquiera con
  la URL podía listar o borrar imágenes y generar firmas de upload.
- **Auth bypass cerrado:** `authMiddleware` validaba el JWT con `jwt.decode` (sin verificar
  firma), por lo que un token falsificado con `sub`/rol de admin pasaba. Ahora la firma se
  verifica contra Supabase; un token forjado responde `401`.
- `.gitignore` cubría `.env`, `.env.local` y `.env.*.local`, pero **no** `.env.production`
  ni `.env.staging`: un archivo con credenciales de producción se podía commitear sin que
  git lo frenara. Se reemplazó por `.env.*` con excepción explícita `!.env.example`, de modo
  que cualquier variante futura queda ignorada por defecto. Se agregaron además `.claude/`,
  `.playwright-mcp/` y capturas de pantalla (`*.png`, `*.jpg`, `*.jpeg`, `*.webp`), que el
  repo raíz ya ignoraba y este no. Verificado con `git check-ignore`; no había ningún
  secreto trackeado.

---

## 🎯 Visión General

Se ha completado una migración integral del proyecto `lia-ecommerce` de **MongoDB Atlas** a **PostgreSQL en Supabase**, manteniendo toda la lógica de negocio intacta.

---

## 📦 Cambios de Dependencias

### ➖ Removidas
| Paquete | Versión | Razón |
|---------|---------|-------|
| `mongoose` | ^8.0.0 | ODM específico para MongoDB |

### ➕ Añadidas
| Paquete | Versión | Propósito |
|---------|---------|----------|
| `pg` | ^8.11.3 | Cliente nativo de PostgreSQL |

### ℹ️ Sin cambios (actualizadas versiones menores)
- `bcryptjs`, `cors`, `dotenv`, `express`, `nodemon`

**Archivo**: [package.json](package.json#L1)

---

## 📂 Estructura de Archivos

### Archivos Creados (Nuevos)

```
📁 config/
   ├── initDatabase.js      ✨ Inicializa tablas PostgreSQL
   └── migrateData.js       ✨ Script para migrar datos de MongoDB
   
📁 middleware/
   └── authMiddleware.js    ✨ Middlewares de autenticación
   
📁 docs/
   └── SUPABASE_AUTH.md     ✨ Guía de integración con Supabase Auth

📄 .env.example            ✨ Plantilla de variables de entorno
📄 .gitignore              ✨ Archivos a ignorar en Git
📄 README.md               ✨ Documentación actualizada (actualizado)
📄 CHANGELOG.md            ✨ Este archivo
```

### Archivos Modificados

| Archivo | Cambios |
|---------|---------|
| [package.json](package.json) | Actualizado: dependencias, nombre, descripción, scripts |
| [server.js](server.js) | Actualizado: importes, middleware, manejo de errores |
| [config/database.js](config/database.js) | Reescrito: conexión PostgreSQL con pool de pg |
| [models/User.js](models/User.js) | Reescrito: de esquema Mongoose a clase con métodos SQL |
| [controllers/userController.js](controllers/userController.js) | Reescrito: de Mongoose queries a SQL directo |
| [routes/userRoutes.js](routes/userRoutes.js) | Actualizado: nueva ruta GET /api/users/auth/:userId |
| [.env](.env) | Actualizado: variables PostgreSQL/Supabase |

---

## 🔄 Cambios Detallados por Archivo

### 1. **package.json**
**Antes:**
```json
{
  "name": "mvc-node-mongodb",
  "dependencies": {
    "mongoose": "^8.0.0"
  }
}
```

**Después:**
```json
{
  "name": "lia-ecommerce",
  "dependencies": {
    "pg": "^8.11.3"
  },
  "scripts": {
    "init-db": "node config/initDatabase.js"
  }
}
```

### 2. **config/database.js**
**Antes:** 15 líneas con conexión Mongoose a MongoDB Atlas
**Después:** 31 líneas con Pool de PostgreSQL y SSL para Supabase

**Cambios clave:**
- ❌ Elimina: `mongoose.connect()`
- ✅ Añade: `Pool` de `pg` con configuración Supabase
- ✅ Añade: Manejo de errores de conexión

### 3. **models/User.js**
**Transformación completa**: De esquema Mongoose a clase con métodos estáticos

| Método | Antes | Después |
|--------|-------|---------|
| `findOne()` | Mongoose | `findByEmail()` o `findById()` |
| `find()` | Mongoose | `findAll(limit, offset)` |
| `findById()` | Mongoose | Reescrito con SQL |
| `create()` | Mongoose | SQL INSERT con validaciones |
| `findByIdAndUpdate()` | Mongoose | Transacción SQL UPDATE |
| `findByIdAndDelete()` | Mongoose | SQL DELETE con verificación |
| ➕ `findByUserId()` | N/A | **Nuevo** para Supabase Auth |

**Nueva estructura de tabla:**
```sql
profiles (
  id UUID,
  user_id UUID,        -- Referencia a auth.users de Supabase
  name VARCHAR(100),
  email VARCHAR(255),
  role VARCHAR(20),
  created_at, updated_at TIMESTAMP
)
```

### 4. **controllers/userController.js**
**Cambios principales:**

| Endpoint | Cambios |
|----------|---------|
| POST /login | Preparado para Supabase Auth |
| GET / | Añade paginación (limit, offset) |
| GET /:id | Búsqueda por UUID en lugar de ObjectId |
| POST / | Usa `User.create()` con transacciones |
| PUT /:id | Actualización parcial con validaciones |
| DELETE /:id | Soft delete compatible |
| ➕ GET /auth/:userId | **Nuevo** endpoint para Supabase User ID |

### 5. **routes/userRoutes.js**
```javascript
// Antes (Mongoose)
router.get('/:id', getUserById);

// Después (SQL + Nueva ruta)
router.get('/:id', getUserById);              // UUID
router.get('/auth/:userId', getUserByAuthId); // Supabase Auth ID
```

### 6. **server.js**
**Cambios estructurales:**
- ❌ Elimina: `require('mongoose')`
- ✅ Actualiza: Destructuring de `connectDB`
- ✅ Añade: Ruta `/health` para monitores
- ✅ Mejora: Manejo global de errores
- ✅ Mejora: Logs más informativos

### 7. **.env**
**Antes:**
```env
MONGODB_URI=mongodb+srv://user:pwd@cluster.mongodb.net/db
PORT=3000
```

**Después:**
```env
DB_HOST=db.nakhbsncabvwyrezhfsf.supabase.co
DB_PORT=5432
DB_USER=postgres
DB_PASSWORD=***
DB_NAME=postgres
PORT=3000
```

---

## 🗄️ Cambios en Base de Datos

### Nueva Tabla: `profiles`
```sql
CREATE TABLE profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL UNIQUE,
  name VARCHAR(100) NOT NULL,
  email VARCHAR(255) NOT NULL UNIQUE,
  role VARCHAR(20) NOT NULL DEFAULT 'user' 
    CHECK (role IN ('user', 'admin')),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
```

### Índices Creados
- `idx_profiles_email` - Búsqueda rápida por email
- `idx_profiles_user_id` - Búsqueda rápida por user_id

### Triggers Automáticos
- Función: `update_updated_at_column()` - Actualiza `updated_at` automáticamente

---

## 🔄 Mapeo de Operaciones

### Consultas de Usuario

| Operación | MongoDB | PostgreSQL |
|-----------|---------|-----------|
| Crear usuario | `User.create({...})` | `pool.query('INSERT INTO...')` |
| Buscar por email | `User.findOne({email})` | `pool.query('SELECT * WHERE email')` |
| Buscar por ID | `User.findById(id)` | `pool.query('SELECT * WHERE id')` |
| Listar todos | `User.find()` | `pool.query('SELECT * LIMIT... OFFSET...')` |
| Actualizar | `User.findByIdAndUpdate()` | `pool.query('UPDATE SET...')` |
| Eliminar | `User.findByIdAndDelete()` | `pool.query('DELETE WHERE id')` |

---

## 🔐 Cambios en Autenticación

### Sistema de Roles
✅ Se mantiene igual: `'user'` y `'admin'`

### Integración Supabase
- ➕ **Nuevo campo** `user_id` UUID para vincular con `auth.users` de Supabase
- ➕ **Nuevo método** `findByUserId()` para buscar por Supabase User ID
- 📝 **Documentación** en `docs/SUPABASE_AUTH.md` con ejemplos

---

## 📊 Resumen de Líneas de Código

| Archivo | Antes | Después | Cambio |
|---------|-------|---------|--------|
| package.json | 23 | 24 | +1 |
| server.js | 34 | 60 | +26 |
| config/database.js | 15 | 31 | +16 |
| models/User.js | 34 | 250+ | Reescrito |
| controllers/userController.js | 140 | 270+ | Reescrito |
| routes/userRoutes.js | 17 | 20 | +3 |
| **TOTAL** | **~263** | **~655** | **+392** |

---

## ✅ Checklist de Migración

- [x] Actualizar dependencias en package.json
- [x] Reescribir config/database.js para PostgreSQL
- [x] Crear script de inicialización de tablas
- [x] Migrar esquema User a tabla SQL
- [x] Reescribir controlador de usuarios
- [x] Actualizar rutas
- [x] Configurar variables de entorno
- [x] Crear documentación de Supabase Auth
- [x] Script de migración de datos
- [x] Middleware de autenticación
- [x] .gitignore actualizado
- [x] README.md actualizado

---

## 🚀 Próximos Pasos

1. **Instalar dependencias:**
   ```bash
   npm install
   ```

2. **Inicializar la base de datos:**
   ```bash
   npm run init-db
   ```

3. **Iniciar servidor:**
   ```bash
   npm run dev
   ```

4. **(Opcional) Migrar datos existentes:**
   ```bash
   npm node config/migrateData.js
   ```

---

## 📚 Documentación

- **Configuración**: Ver [README.md](README.md)
- **Autenticación Supabase**: Ver [docs/SUPABASE_AUTH.md](docs/SUPABASE_AUTH.md)
- **Variables de entorno**: Ver [.env.example](.env.example)

---

## 🔗 URL de Conexión

| Parámetro | Valor |
|-----------|-------|
| Host | `db.nakhbsncabvwyrezhfsf.supabase.co` |
| Puerto | `5432` |
| Usuario | `postgres` |
| Base de datos | `postgres` |
| SSL | Requerido |

---

## 💡 Notas Importantes

1. **MongoDB Object ID vs PostgreSQL UUID**
   - Todos los IDs ahora son UUIDs (128 bits)
   - Las búsquedas funcionan igual pero con formato diferente

2. **Contraseñas y Autenticación**
   - Supabase Auth maneja las contraseñas de forma más segura
   - La tabla `profiles` no almacena contraseñas (solo metadatos)

3. **Transacciones**
   - Implementadas en operaciones críticas (create, update, delete)
   - Mayor integridad de datos

4. **Rendimiento**
   - Índices optimizados para consultas frecuentes
   - Paginación en listados

---

## 📞 Soporte

Si encuentras problemas:

1. Verifica las credenciales de Supabase en `.env`
2. Ejecuta `npm run init-db` para recrear tablas
3. Revisa logs del servidor: `console.error()`
4. Consulta [docs/SUPABASE_AUTH.md](docs/SUPABASE_AUTH.md)

---

**Versión**: 1.0.0  
**Fecha de Migración**: Marzo 2026  
**Estado**: ✅ Completado
