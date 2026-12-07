-- ============================================================================
-- Código de arrepentimiento por año y sin truncar (withdrawal_requests.code) — 2026-12-05
-- ============================================================================
-- PROBLEMA (auditoría 2026-12-05, N-012)
--  El default era 'ARR-AAAA-' || lpad(nextval(...)::text, 4, '0'). `lpad` con largo 4
--  TRUNCA: el número 10000 da '1000', choca con el índice único y el formulario
--  (obligatorio por ley) responde 500. Además el número no volvía a 1 cada año y el
--  año salía en UTC (el 31/12 a las 21 h de Argentina ya decía el año siguiente).
--
-- FIX
--  Función next_withdrawal_code(): un contador por año (tabla withdrawal_code_counters,
--  upsert atómico con lock de fila: dos solicitudes simultáneas nunca repiten número),
--  año en hora de Argentina y al menos 4 dígitos sin recortar (ARR-2027-0001 … ARR-2027-12345).
--  El año en curso arranca desde el último número ya emitido, así no se repite ningún código.
--
-- ORDEN DE DEPLOY
--  Independiente del código: el backend no arma el código, lo lee de la base.
--
-- CÓMO APLICAR
--  Supabase -> SQL Editor -> pegar y ejecutar. Es idempotente y transaccional.
--
-- VUELTA ATRÁS
--  ALTER TABLE public.withdrawal_requests ALTER COLUMN code SET DEFAULT
--    ('ARR-' || to_char(now(), 'YYYY') || '-' || lpad(nextval('public.withdrawal_code_seq')::text, 4, '0'));
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.withdrawal_code_counters (
  "year" integer PRIMARY KEY,
  "last_value" integer NOT NULL CHECK (last_value > 0)
);

-- Solo la usa la función (que corre con el rol del backend); nada de la API de datos.
ALTER TABLE public.withdrawal_code_counters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.withdrawal_code_counters FROM anon, authenticated;

-- Punto de partida del año en curso: el mayor número ya emitido con ese prefijo.
INSERT INTO public.withdrawal_code_counters (year, last_value)
SELECT y.year, max(substring(w.code FROM '^ARR-\d{4}-(\d+)$')::integer)
  FROM (SELECT extract(year FROM now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::integer AS year) y
  JOIN public.withdrawal_requests w ON w.code LIKE 'ARR-' || y.year || '-%'
 GROUP BY y.year
ON CONFLICT (year) DO NOTHING;

CREATE OR REPLACE FUNCTION public.next_withdrawal_code()
RETURNS text
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  current_year integer := extract(year FROM now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::integer;
  next_value integer;
BEGIN
  INSERT INTO public.withdrawal_code_counters AS c (year, last_value)
  VALUES (current_year, 1)
  ON CONFLICT (year) DO UPDATE SET last_value = c.last_value + 1
  RETURNING c.last_value INTO next_value;

  RETURN 'ARR-' || current_year || '-' || lpad(next_value::text, greatest(4, length(next_value::text)), '0');
END;
$$;

REVOKE ALL ON FUNCTION public.next_withdrawal_code() FROM PUBLIC, anon, authenticated;

ALTER TABLE public.withdrawal_requests ALTER COLUMN code SET DEFAULT public.next_withdrawal_code();

COMMIT;

-- PRUEBA MANUAL (opcional, dentro de una transacción que se descarta):
--   BEGIN;
--   UPDATE public.withdrawal_code_counters SET last_value = 9999
--    WHERE year = extract(year FROM now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::integer;
--   SELECT public.next_withdrawal_code();   -- ARR-AAAA-10000 (antes: ARR-AAAA-1000, duplicado)
--   ROLLBACK;
