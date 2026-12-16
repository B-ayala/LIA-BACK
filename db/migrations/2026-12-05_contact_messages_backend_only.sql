-- ============================================================================
-- Contacto solo por el backend (public.contact_messages) — 2026-12-05
-- ============================================================================
-- PROBLEMA (auditoría 2026-12-05, N-002)
--  El formulario de Contacto insertaba directo en Supabase con la anon key: sin
--  captcha, sin límite por IP, sin validación de borde y sin mail de aviso a la
--  tienda. Cualquiera con la anon key (pública) podía llenar la tabla.
--
-- FIX
--  El front ahora postea a POST /api/contact (zod + Turnstile + rate limit + mail)
--  y el admin lee por GET /api/contact. El backend conecta como `postgres`, así que
--  anon y authenticated ya no necesitan ningún permiso sobre la tabla.
--
-- ORDEN DE DEPLOY
--  Aplicar DESPUÉS de desplegar el front nuevo. Si se aplica antes, el formulario
--  viejo (que todavía inserta con la anon key) responde error hasta el deploy.
--
-- CÓMO APLICAR
--  Supabase -> SQL Editor -> pegar y ejecutar. Es idempotente y transaccional.
--
-- VUELTA ATRÁS
--  GRANT INSERT, SELECT ON public.contact_messages TO anon, authenticated;
--  CREATE POLICY contact_insert_public ON public.contact_messages
--    FOR INSERT TO anon, authenticated WITH CHECK (true);
--  CREATE POLICY contact_select_admin ON public.contact_messages
--    FOR SELECT TO anon, authenticated USING (public.is_admin());
--  (definiciones de 2026-08-09_rls_hardening.sql, sección 6)
-- ============================================================================

BEGIN;

DROP POLICY IF EXISTS "contact_insert_public" ON public.contact_messages;
DROP POLICY IF EXISTS "contact_select_admin" ON public.contact_messages;

REVOKE ALL ON public.contact_messages FROM anon, authenticated;

-- RLS sigue habilitada y sin policies: la tabla queda cerrada para la API de datos.
ALTER TABLE public.contact_messages ENABLE ROW LEVEL SECURITY;

COMMIT;
