BEGIN;

-- Additive post moderation metadata. Existing rows and content are preserved.
ALTER TABLE public.posts
    ADD COLUMN IF NOT EXISTS is_pinned BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS pinned_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS pinned_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS hidden_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS hidden_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS comments_locked BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS posts_active_pinned_idx
    ON public.posts (family_space_id, pinned_at DESC, created_at DESC)
    WHERE is_pinned = true AND deleted_at IS NULL;

NOTIFY pgrst, 'reload schema';
COMMIT;
