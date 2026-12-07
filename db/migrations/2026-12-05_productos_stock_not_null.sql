-- ============================================================================
-- productos.stock nunca NULL — 2026-12-05
-- ============================================================================
-- PROBLEMA (auditoría 2026-12-05, N-007)
--  Con stock = NULL el front mostraba el producto como disponible sin límite y el
--  checkout del backend lo rechazaba como "sin stock": el comprador se enteraba
--  recién al pagar. El front ya trata NULL como 0; esto lo hace imposible en la base.
--
-- ANTES DE APLICAR: mirar qué productos quedarían en 0
--   SELECT id, name, status, variants IS NOT NULL AS tiene_talles
--     FROM public.productos WHERE stock IS NULL ORDER BY id;
--  Si alguno tiene stock real por talle, cargarlo desde el admin (Stock) después de
--  aplicar: hasta entonces queda "sin stock", que es lo que el checkout ya hacía.
--
-- FIX
--  NULL -> 0, DEFAULT 0 y NOT NULL. El CHECK de stock >= 0 existente no cambia.
--
-- ORDEN DE DEPLOY
--  Independiente del código (front y back ya tratan NULL como sin stock).
--
-- CÓMO APLICAR
--  Supabase -> SQL Editor -> pegar y ejecutar. Es idempotente y transaccional.
--
-- VUELTA ATRÁS
--  ALTER TABLE public.productos ALTER COLUMN stock DROP NOT NULL;
--  (los NULL convertidos a 0 no se pueden distinguir después: anotar los ids del SELECT de arriba).
-- ============================================================================

BEGIN;

UPDATE public.productos SET stock = 0 WHERE stock IS NULL;

ALTER TABLE public.productos ALTER COLUMN stock SET DEFAULT 0;
ALTER TABLE public.productos ALTER COLUMN stock SET NOT NULL;

COMMIT;
