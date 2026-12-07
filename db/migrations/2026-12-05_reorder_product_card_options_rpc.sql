-- ============================================================================
-- Reordenar opciones de card en UNA sentencia (rpc reorder_product_card_options) — 2026-12-05
-- ============================================================================
-- PROBLEMA (auditoría 2026-12-05, N-018)
--  El admin reordenaba con un UPDATE por opción (N requests en paralelo). Si uno
--  fallaba, el orden quedaba mezclado (unos guardados y otros no) y la caché vieja.
--
-- FIX
--  Una función que actualiza todas las posiciones en un solo UPDATE: o se guardan
--  todas o ninguna. SECURITY INVOKER: corre con los permisos de quien llama, así que
--  aplica la RLS existente (product_card_options_update_admin → solo admin).
--
-- ORDEN DE DEPLOY
--  Indistinto: si el front nuevo no encuentra la función, vuelve al método anterior.
--
-- CÓMO APLICAR
--  Supabase -> SQL Editor -> pegar y ejecutar. Es idempotente y transaccional.
--
-- VUELTA ATRÁS
--  DROP FUNCTION IF EXISTS public.reorder_product_card_options(jsonb);
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.reorder_product_card_options(p_items jsonb)
RETURNS integer
LANGUAGE sql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  WITH items AS (
    SELECT (item->>'id')::uuid AS id, (item->>'order')::integer AS position
      FROM jsonb_array_elements(p_items) AS item
  ), updated AS (
    UPDATE public.product_card_options o
       SET "order" = items.position
      FROM items
     WHERE o.id = items.id
    RETURNING o.id
  )
  SELECT count(*)::integer FROM updated;
$$;

REVOKE ALL ON FUNCTION public.reorder_product_card_options(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reorder_product_card_options(jsonb) TO authenticated;

-- PostgREST tiene que ver la función nueva sin esperar el próximo reinicio.
NOTIFY pgrst, 'reload schema';

COMMIT;
