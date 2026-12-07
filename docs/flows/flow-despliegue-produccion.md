# Flujo: Despliegue a producción (dominio, hosting y CORS)

## Objetivo
Dejar la tienda accesible en `liaa.com.ar` con el frontend en Vercel, el backend en Render
y el CORS habilitado, sin cambios de código: todo se resuelve con configuración en paneles.

## Actores
- **DonWeb** — revendedor donde se compró el dominio. Es el **único panel** que se toca para
  administrarlo (incluida la delegación de nameservers). No se entra a nic.ar.
- **NIC Argentina** — autoridad de `.com.ar`. Aprueba el registro (24–48 h) y publica la delegación.
- **Vercel** — hosting del frontend (Vite + React) y proveedor de DNS del dominio.
- **Render** — hosting del backend Express (`lia-back.onrender.com`).
- **Supabase** — Postgres + Auth. El front le pega directo para catálogo, auth y contenido.
- **Navegador del cliente** — quien aplica la política de CORS.

## Pre-condiciones
- Dominio registrado y en estado **DOMINIO ACTIVO** en DonWeb (los pasos de DNS no sirven antes).
- Proyecto del front desplegado en Vercel y backend desplegado en Render.

## Cadena de dependencias
Cada eslabón necesita el anterior. Saltear el orden es la causa más común de fallas:

```
Registro del dominio → Zona DNS en Vercel → Delegación en DonWeb → Env vars (Vercel + Render)
```

## Pasos principales (happy path)
1. **DonWeb** — el dominio termina el trámite en NIC.ar y pasa a *DOMINIO ACTIVO*.
2. **Vercel → Settings → Domains** — agregar `liaa.com.ar` **y** `www.liaa.com.ar`.
   Son dos registros distintos: el `www` no viene incluido con el apex. Esto crea la zona DNS
   y dispara la emisión automática del certificado TLS (Let's Encrypt, sin costo).
3. **DonWeb → Mis Dominios → liaa.com.ar → DNS / Delegación** — reemplazar los nameservers de
   DonWeb por los que indique Vercel (`ns1.vercel-dns.com` / `ns2.vercel-dns.com`).
   La propagación tarda de minutos a horas.
4. **Vercel → Environment Variables** — verificar `VITE_API_URL_LOCAL` (ver tabla abajo) y
   **redeployar**: Vite compila las variables dentro del bundle, guardar no alcanza.
5. **Render → Service → Environment** — agregar los dos orígenes nuevos a `FRONTEND_URL` y
   guardar con redeploy, para que el proceso tome el valor nuevo.
6. Verificar: ambos dominios resuelven, el sitio carga por HTTPS y el checkout completa un pago.

## Caminos alternativos
- **Paso 2 antes del 3, siempre.** Si se delega a Vercel antes de crear la zona, los
  nameservers reciben consultas de un dominio que no conocen y responden error (SERVFAIL).
- **DNS fuera de Vercel** (ej. Cloudflare): válido. Se cargan los NS de ese proveedor en DonWeb
  y ahí se crean el `A`/`CNAME` del apex y del `www` apuntando a Vercel.
- **Redirección `www` → apex** (o al revés): no exime de agregar **ambos** a `FRONTEND_URL`.
  El navegador manda el `Origin` del dominio donde arrancó la request, antes de la redirección.

## Errores esperados

| Síntoma | Causa | Dónde se arregla |
|---|---|---|
| DNS responde **SERVFAIL** | El dominio existe y está delegado, pero los nameservers no tienen la zona cargada (o el registro sigue en trámite). | Vercel (crear zona) / esperar a NIC.ar |
| DNS responde **NXDOMAIN** | El dominio no existe: no se registró o venció. | DonWeb |
| El apex anda y `www` da error | Falta el registro del subdominio; no se hereda del apex. | Vercel → Domains |
| El navegador bloquea las requests y la consola dice *"No 'Access-Control-Allow-Origin' header"* | El origen no está en `FRONTEND_URL`. El server responde 200 pero sin el header: el bloqueo es del lado del cliente y no deja rastro en los logs del backend. | Render → Environment |
| Preflight `OPTIONS` devolvía **500** | Regresión histórica: el callback de CORS emitía `new Error()` y el error subía al handler global de Express. Resuelto en `config/cors.js` usando `callback(null, false)`. | Ya corregido en código |
| El sitio carga pero no trae productos ni deja loguear | `VITE_API_URL_LOCAL` apunta a `localhost`: en producción resuelve a la máquina del visitante. | Vercel → Env vars + redeploy |

## Diagrama

```mermaid
flowchart TD
    U["Cliente<br/>www.liaa.com.ar"] -->|1. Resuelve DNS| DNS{{"NS de Vercel<br/>delegados desde DonWeb"}}
    DNS -->|2. HTML + JS| V["Vercel — Frontend<br/>VITE_API_URL_LOCAL"]
    V -->|3. Catálogo / Auth| S[("Supabase<br/>Postgres + Auth")]
    V -->|4. Órdenes, pagos, envíos<br/>Origin: https://www.liaa.com.ar| C{"CORS<br/>¿Origin en FRONTEND_URL?"}
    C -->|Sí| R["Render — Backend Express<br/>/api/*"]
    C -->|No| X["Sin Access-Control-Allow-Origin<br/>el navegador descarta la respuesta"]
    R --> S
    R -->|Pagos| MP["Mercado Pago"]
```

## Datos involucrados — variables de entorno

| Variable | Dónde se carga | Valor en producción | Atención |
|---|---|---|---|
| `FRONTEND_URL` | Render (backend) | CSV de orígenes: `http://localhost:5173,https://damiana-bella.vercel.app,https://lia-front-beta.vercel.app,https://liaa.com.ar,https://www.liaa.com.ar` | Sin espacios entre comas. Alimenta el CORS y los `back_urls` de Mercado Pago. Cada dominio del front va listado explícitamente. |
| `VITE_API_URL_LOCAL` | Vercel (frontend) | `https://lia-back.onrender.com/api` | **Pese al sufijo `_LOCAL`, es la URL del backend en todos los entornos.** Debe terminar en `/api`. Requiere redeploy para tomar efecto. |
| `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` | Vercel (frontend) | Proyecto Supabase | Claves públicas por diseño; la protección real es RLS en la base. |

En desarrollo (`NODE_ENV != production`) el backend acepta además cualquier `localhost` o
`127.0.0.1` en cualquier puerto, porque Vite cambia de puerto solo cuando el anterior está
ocupado. Ver `config/cors.js`.

## Cómo verificar

```bash
# 1. Resolución DNS de ambos dominios (deben devolver IPs de Vercel)
nslookup liaa.com.ar 8.8.8.8
nslookup www.liaa.com.ar 8.8.8.8

# 2. Preflight CORS real contra el backend.
#    Debe responder 204 e incluir el header Access-Control-Allow-Origin.
curl -i -X OPTIONS https://lia-back.onrender.com/api/products \
  -H "Origin: https://www.liaa.com.ar" \
  -H "Access-Control-Request-Method: POST"
```

Un preflight sin el header `Access-Control-Allow-Origin` en la respuesta significa que el
origen **no** está habilitado, aunque el status sea 200.

## Riesgos operativos
- **Arranque en frío en Render.** Si el servicio está en un plan que se suspende por
  inactividad, la primera request después de un rato tarda varios segundos (medido el
  2026-12-05: 16 s en `GET /api/products`). Mientras tanto el catálogo, el login y el checkout
  quedan esperando.
- **Plan de Vercel.** El plan Hobby cubre dominio propio y TLS, pero según los términos de Vercel
  es para uso personal/no comercial; una tienda que cobra encuadra en Pro. Alternativa sin esa
  restricción para el DNS: Cloudflare.
- **Propagación de DNS.** Los cambios de nameservers no son inmediatos. Un dominio que no
  resuelve dentro de las primeras horas no implica error de configuración.

## Orden de despliegue 2026-10-06

Cambios que se publican juntos: idempotencia de checkout, restricción de UPDATE sobre
`ventas`, firma obligatoria del webhook de Mercado Pago y front con `Idempotency-Key`.
El orden importa: un backend sin `Idempotency-Key` en `allowedHeaders` de CORS rechazaría
el preflight del front nuevo (el checkout dejaría de funcionar), y una base sin la columna
hace fallar el INSERT del backend nuevo cuando recibe la key.

| Paso | Dónde | Qué | Por qué en este orden |
|---|---|---|---|
| 1 | Supabase (SQL editor) | Correr `db/migrations/2026-10-06_idempotency_key.sql` | Agrega `ventas.idempotency_key` (nullable) e índice único parcial `ventas_user_idempotency_key_uidx`. Tiene que existir antes de que el backend nuevo reciba una request con `Idempotency-Key`. |
| 2 | Supabase (SQL editor) | Correr `db/migrations/2026-10-06_ventas_restrict_update.sql` | Deja a `authenticated` con UPDATE solo sobre `ventas.dispatch_status`. No depende del backend (corre como `postgres`) ni del front nuevo. |
| 3 | Render -> Environment | Cargar `MP_WEBHOOK_SECRET` (clave secreta de la integración de MP) | Con la variable definida el webhook exige firma. Cargarla **antes o junto con el deploy** del backend; si se carga después, el webhook queda aceptando sin firma hasta entonces (el arranque loguea `mp_webhook_unsigned`). |
| 4 | Render | Deploy del backend | Debe estar vivo antes que el front: el front nuevo ya manda `Idempotency-Key` (CORS lo permite desde este backend) y espera el 503 `AUTH_UNAVAILABLE`. |
| 5 | Vercel | Deploy del front | Último: depende de los pasos 1 y 4. |

### Verificación

Paso 1 (columna e índice):
```sql
SELECT column_name, is_nullable FROM information_schema.columns
 WHERE table_schema = 'public' AND table_name = 'ventas' AND column_name = 'idempotency_key';
-- 1 fila, is_nullable = YES
SELECT indexdef FROM pg_indexes
 WHERE schemaname = 'public' AND indexname = 'ventas_user_idempotency_key_uidx';
-- 1 fila: UNIQUE (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL
```

Paso 2 (privilegios de columna; debe listar solo `dispatch_status`):
```sql
SELECT column_name, privilege_type FROM information_schema.column_privileges
 WHERE table_schema = 'public' AND table_name = 'ventas'
   AND grantee = 'authenticated' AND privilege_type = 'UPDATE';
```
Además, como admin en el panel Despachos: cambiar el estado de un pedido debe seguir
funcionando y, al pasar a `despachado`, `dispatched_at` debe quedar seteado.

Paso 3 y 4 (webhook): en los logs de arranque del backend NO debe aparecer
`mp_webhook_unsigned` con `phase: 'startup'`. Un POST a `/api/orders/mp-webhook` sin
`x-signature` debe responder 401.

### Rollback

- **Paso 2** (el más probable de necesitar revertir si algo del panel deja de guardar):
  `GRANT UPDATE ON public.ventas TO authenticated;` (restaura el UPDATE a nivel tabla; la
  policy `ventas_update_admin` sigue limitando a admins). El `REVOKE ALL ... FROM anon` no
  se revierte salvo que se necesite explícitamente.
- **Paso 1:** no hace falta revertirlo para volver atrás el backend (la columna es nullable
  y el backend viejo la ignora). Solo si se quiere eliminar del todo:
  `DROP INDEX IF EXISTS public.ventas_user_idempotency_key_uidx; ALTER TABLE public.ventas DROP COLUMN IF EXISTS idempotency_key;`
  (se pierde la trazabilidad de las keys ya guardadas).
- **Paso 3:** vaciar `MP_WEBHOOK_SECRET` en Render desactiva la exigencia de firma (el
  webhook vuelve a aceptarse sin firma y se loguea el aviso).
- **Pasos 4 y 5:** redeploy del commit anterior en Render / Vercel. Si se revierte el
  backend, revertir también el front (el front nuevo manda `Idempotency-Key` y el backend
  viejo bloquearía el preflight por CORS). Un front viejo con backend nuevo funciona: no
  manda la key y el backend se comporta como antes.

## Orden de despliegue 2026-12-05 (auditoría juez)

Cambios que se publican juntos: cancelación de MP por referencia de compra (N-001), contacto por
la API con captcha (N-002), captcha en arrepentimiento (N-003), re-aceptación de Términos en el
checkout (N-004), stock NOT NULL (N-007), código de arrepentimiento por año (N-012), reordenar
opciones de cards en una transacción (N-018), sitemap y meta por producto (N-019) y endurecimiento
de auth (S-001 a S-005).

| Paso | Dónde | Qué | Por qué en este orden |
|---|---|---|---|
| 1 | Supabase (SQL editor) | `db/migrations/2026-12-05_productos_stock_not_null.sql` | Independiente del código: pasa los `stock` null a 0. El front y el back nuevos ya tratan null como 0. **Aplicado 2026-12-05.** |
| 2 | Supabase (SQL editor) | `db/migrations/2026-12-05_withdrawal_code_per_year.sql` | Cambia el DEFAULT de `withdrawal_requests.code`; el backend no lo genera, así que no depende del deploy. Siembra el contador del año con el último código existente. **Aplicado 2026-12-05.** |
| 3 | Supabase (SQL editor) | `db/migrations/2026-12-05_reorder_product_card_options_rpc.sql` | El front nuevo usa la función y, si no existe (`PGRST202`), vuelve al método anterior: puede ir antes o después, pero antes evita el camino lento. Incluye `NOTIFY pgrst, 'reload schema'`. **Aplicado 2026-12-05.** |
| 4 | Render | Deploy del backend | Antes que el front: el front nuevo manda `mp-cancel { orderIds, purchaseRef }` (el backend viejo solo acepta el array y respondería 400) y `POST /api/contact`. El backend nuevo acepta los dos formatos de `mp-cancel`. |
| 5 | Vercel | Deploy del front (con `VITE_TURNSTILE_SITE_KEY` cargada) | Depende del paso 4. Las funciones `api/sitemap.js` y `api/product-meta.js` usan `SUPABASE_URL`/`SUPABASE_ANON_KEY` o, si no están, las `VITE_*` del mismo proyecto. |
| 6 | Render -> Environment | Cargar `TURNSTILE_SECRET_KEY` | **Recién con el front del paso 5 en línea.** Con la variable cargada el backend exige captcha en registro, contacto y arrepentimiento; un front viejo (sin widget) recibiría 400 `CAPTCHA_REQUIRED`. Sin la variable el captcha queda apagado y siguen los límites por IP. |
| 7 | Supabase (SQL editor) | `db/migrations/2026-12-05_contact_messages_backend_only.sql` | **Último.** Quita las policies de `contact_messages` para anon/authenticated. Si se corre antes del paso 5, el formulario de contacto del front viejo (que insertaba directo en Supabase) deja de funcionar. |

N-006 (costo del correo duplicado en front y back) no se tocó: si se cambia el costo, hay que
cambiarlo en los dos repos en el mismo despliegue.

### Verificación

- Paso 1: `SELECT count(*) FROM public.productos WHERE stock IS NULL;` → 0, y
  `SELECT is_nullable FROM information_schema.columns WHERE table_name='productos' AND column_name='stock';` → `NO`.
- Paso 2: `SELECT public.next_withdrawal_code();` **dentro de una transacción con ROLLBACK** (si no, consume un número) → `ARR-<año>-<n>`.
- Paso 3: `SELECT proname FROM pg_proc WHERE proname = 'reorder_product_card_options';` → 1 fila; en el panel, reordenar las opciones de las cards hace una sola request `rpc/reorder_product_card_options`.
- Paso 4: en los logs de arranque no aparece `missing_migration` (si aparece, nombra `tabla.columna` y el script SQL que falta).
- Paso 5: `https://liaa.com.ar/sitemap.xml` devuelve XML con productos; una compra de MP cancelada desde la pantalla de resultado libera el stock al instante.
- Paso 6: enviar el formulario de contacto y uno de arrepentimiento resolviendo el captcha → 201.
- Paso 7: con la anon key, `select` e `insert` sobre `contact_messages` fallan; el formulario de contacto sigue funcionando y el mensaje aparece en Panel → Mensajes.

### Rollback

- **Pasos 4 y 5:** redeploy del commit anterior. Revertir el backend obliga a revertir el front
  (el `mp-cancel` nuevo daría 400). Un front viejo con el backend nuevo funciona.
- **Paso 6:** vaciar `TURNSTILE_SECRET_KEY` apaga el captcha.
- **Paso 7:** si hubo que volver al front viejo, volver a dar `INSERT, SELECT` a anon/authenticated y
  recrear las policies `contact_insert_public` / `contact_select_admin` (instrucciones en el encabezado del script).
- **Pasos 1 a 3:** no hace falta revertirlos para volver atrás el código.
