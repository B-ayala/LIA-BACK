-- ============================================================================
-- Slides "péndulo" en el carrusel — 2026-12-01
--
-- CONTEXTO
-- El admin puede crear un tercer tipo de slide: una ficha 3D con el logo que
-- se balancea y hace de cortina entre preguntas y respuestas. Se guarda en
-- `carousel_images` igual que los banners: `kind = 'pendulum'`, `url` vacío y
-- toda la configuración (textos, colores, velocidad, logo) en `design` (jsonb).
--
-- FIX
-- Dos CHECK de la tabla solo contemplan 'image' y 'banner' (definiciones
-- leídas de la base el 2026-12-01):
--   carousel_images_kind_check:   kind IN ('image', 'banner')
--   carousel_images_design_check: image => design NULL;
--                                 banner => design NOT NULL y <= 32 KB
-- Se reemplazan ambos por nombre, conservando las reglas de image y banner y
-- sumando pendulum con las mismas que banner (design obligatorio, <= 32 KB;
-- un péndulo completo con 8 pares ocupa ~3 KB).
-- carousel_images_navbar_color_check no se toca.
--
-- SEGURIDAD
-- No cambia RLS ni GRANTs: la escritura sigue siendo solo admin. El front
-- sanea `design` al leerlo (textos con tope de largo, colores hex, logo solo
-- https), así que un JSON adulterado no puede inyectar nada en la página.
--
-- CÓMO APLICAR
--  Supabase → SQL Editor → pegar y ejecutar. Es idempotente y transaccional:
--  si algo falla no queda nada a medias.
--
-- ROLLBACK (solo si no hay filas 'pendulum'; si las hay, borrarlas antes)
--  Recrear los dos CHECK con las definiciones originales de arriba.
-- ============================================================================

BEGIN;

ALTER TABLE public.carousel_images DROP CONSTRAINT IF EXISTS carousel_images_kind_check;
ALTER TABLE public.carousel_images DROP CONSTRAINT IF EXISTS carousel_images_design_check;

ALTER TABLE public.carousel_images
  ADD CONSTRAINT carousel_images_kind_check
  CHECK (kind IN ('image', 'banner', 'pendulum'));

ALTER TABLE public.carousel_images
  ADD CONSTRAINT carousel_images_design_check
  CHECK (
    (kind = 'image' AND design IS NULL)
    OR (
      kind IN ('banner', 'pendulum')
      AND design IS NOT NULL
      AND pg_column_size(design) <= 32768
    )
  );

COMMIT;

NOTIFY pgrst, 'reload schema';
