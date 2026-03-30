ALTER TABLE public.furnishing_plan_items
  ADD COLUMN IF NOT EXISTS model_3d_url TEXT,
  ADD COLUMN IF NOT EXISTS model_3d_source TEXT,
  ADD COLUMN IF NOT EXISTS model_3d_generated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS placement_mode TEXT NOT NULL DEFAULT 'add'
    CHECK (placement_mode IN ('add', 'replace')),
  ADD COLUMN IF NOT EXISTS replace_target_id TEXT;

DO $$
DECLARE
  existing_constraint TEXT;
BEGIN
  SELECT conname
  INTO existing_constraint
  FROM pg_constraint
  WHERE conrelid = 'public.effect_images'::regclass
    AND conname = 'effect_images_generation_status_check';

  IF existing_constraint IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.effect_images DROP CONSTRAINT %I', existing_constraint);
  END IF;
END $$;

ALTER TABLE public.effect_images
  ADD CONSTRAINT effect_images_generation_status_check
  CHECK (
    generation_status IN (
      'pending',
      'depth',
      'flux',
      'sam',
      'fill',
      'hotspot',
      'classifying',
      'analyzing',
      'reconstructing',
      'preparing',
      'awaiting_client_render',
      'rendering',
      'compositing',
      'refining',
      'generating',
      'placing',
      'done',
      'failed'
    )
  );
