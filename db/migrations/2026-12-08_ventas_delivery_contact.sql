-- ============================================================================
-- Datos para coordinar el envío con el vendedor — 2026-12-08
--
-- CONTEXTO
-- El checkout suma la forma de entrega "Coordinar con el vendedor"
-- (`shipping_method = 'coordinar'`): el envío se arregla por WhatsApp y se paga
-- aparte. Para que el admin pueda contactar al comprador, la venta guarda los
-- datos que este cargó en el checkout.
--
-- QUÉ HACE
--  1. Agrega a `public.ventas` (todas NULL; las ventas existentes no cambian):
--       delivery_phone     WhatsApp del comprador (8-20 caracteres)
--       delivery_locality  localidad o barrio (2-80)
--       delivery_address   dirección, opcional (hasta 120)
--       delivery_notes     aclaraciones, opcional (hasta 300)
--  2. CHECKs de largo (defensa en profundidad: el backend ya valida en el borde).
--  3. CHECK: una venta 'coordinar' exige WhatsApp y localidad.
--  Lectura: el GRANT SELECT y la RLS de `ventas` no cambian (cada usuario ve sus
--  filas, el admin todas). Escritura: solo el backend (los clientes no tienen INSERT
--  ni UPDATE de estas columnas).
--
-- ORDEN DE DESPLIEGUE
--  1. Aplicar ESTE script.
--  2. Deployar el backend (escribe las columnas solo en ventas 'coordinar').
--  3. Deployar el front (ofrece la opción y muestra los datos en Despachos).
--  Con el backend viejo nada se rompe: no escribe las columnas.
--
-- CÓMO APLICAR
--  Supabase → SQL Editor → pegar y ejecutar. Es idempotente y transaccional.
--  Al final: NOTIFY pgrst para que PostgREST vea las columnas nuevas.
--
-- ROLLBACK (primero volver al front y al backend anteriores)
--  BEGIN;
--    ALTER TABLE public.ventas
--      DROP CONSTRAINT IF EXISTS ventas_coordinar_requires_contact,
--      DROP COLUMN IF EXISTS delivery_notes,
--      DROP COLUMN IF EXISTS delivery_address,
--      DROP COLUMN IF EXISTS delivery_locality,
--      DROP COLUMN IF EXISTS delivery_phone;
--  COMMIT;
-- ============================================================================

BEGIN;

ALTER TABLE public.ventas
  ADD COLUMN IF NOT EXISTS delivery_phone text,
  ADD COLUMN IF NOT EXISTS delivery_locality text,
  ADD COLUMN IF NOT EXISTS delivery_address text,
  ADD COLUMN IF NOT EXISTS delivery_notes text;

ALTER TABLE public.ventas
  DROP CONSTRAINT IF EXISTS ventas_delivery_phone_len,
  DROP CONSTRAINT IF EXISTS ventas_delivery_locality_len,
  DROP CONSTRAINT IF EXISTS ventas_delivery_address_len,
  DROP CONSTRAINT IF EXISTS ventas_delivery_notes_len,
  DROP CONSTRAINT IF EXISTS ventas_coordinar_requires_contact;

ALTER TABLE public.ventas
  ADD CONSTRAINT ventas_delivery_phone_len
    CHECK (delivery_phone IS NULL OR char_length(delivery_phone) BETWEEN 8 AND 20),
  ADD CONSTRAINT ventas_delivery_locality_len
    CHECK (delivery_locality IS NULL OR char_length(delivery_locality) BETWEEN 2 AND 80),
  ADD CONSTRAINT ventas_delivery_address_len
    CHECK (delivery_address IS NULL OR char_length(delivery_address) <= 120),
  ADD CONSTRAINT ventas_delivery_notes_len
    CHECK (delivery_notes IS NULL OR char_length(delivery_notes) <= 300),
  ADD CONSTRAINT ventas_coordinar_requires_contact
    CHECK (shipping_method IS DISTINCT FROM 'coordinar'
           OR (delivery_phone IS NOT NULL AND delivery_locality IS NOT NULL));

COMMIT;

NOTIFY pgrst, 'reload schema';
