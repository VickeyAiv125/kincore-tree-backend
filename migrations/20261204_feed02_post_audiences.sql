BEGIN;

-- Approved space-to-space relationships. Rows represent confirmed connections
-- and are written only by trusted administration.
CREATE TABLE IF NOT EXISTS public.family_connections (
    family_a_id UUID NOT NULL REFERENCES public.family_spaces(id) ON DELETE CASCADE,
    family_b_id UUID NOT NULL REFERENCES public.family_spaces(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'revoked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (family_a_id, family_b_id),
    CHECK (family_a_id < family_b_id)
);
CREATE INDEX IF NOT EXISTS family_connections_peer_idx ON public.family_connections(family_b_id, status);
ALTER TABLE public.family_connections ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.family_connections FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.family_connections TO service_role;

ALTER TABLE public.posts
    ADD COLUMN IF NOT EXISTS audience_branch_id UUID REFERENCES public.family_branches(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS audience_family_ids UUID[] NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS private_media_paths TEXT[] NOT NULL DEFAULT '{}',
    ALTER COLUMN visibility SET DEFAULT 'family',
    ALTER COLUMN comment_permission SET DEFAULT 'audience';
CREATE INDEX IF NOT EXISTS posts_audience_families_idx ON public.posts USING GIN (audience_family_ids);

-- The application reads these through the role-checked backend with service_role.
ALTER TABLE public.posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bookmarks ENABLE ROW LEVEL SECURITY;

INSERT INTO storage.buckets (id, name, public)
VALUES ('post-media', 'post-media', false)
ON CONFLICT (id) DO NOTHING;

NOTIFY pgrst, 'reload schema';
COMMIT;
