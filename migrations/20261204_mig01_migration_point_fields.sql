-- Bring existing migration_points tables in line with the create/edit API.
ALTER TABLE public.migration_points
    ADD COLUMN IF NOT EXISTS date_range_start DATE,
    ADD COLUMN IF NOT EXISTS date_range_end DATE,
    ADD COLUMN IF NOT EXISTS media JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS history_chapters JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS sources TEXT,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;

NOTIFY pgrst, 'reload schema';
