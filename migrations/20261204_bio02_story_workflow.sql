BEGIN;

ALTER TABLE public.family_bios
    ADD COLUMN IF NOT EXISTS bio_period VARCHAR(100),
    ADD COLUMN IF NOT EXISTS next_chapter_id UUID REFERENCES public.family_history(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS bio_status TEXT NOT NULL DEFAULT 'published'
        CHECK (bio_status IN ('pending', 'published', 'rejected', 'removed')),
    ADD COLUMN IF NOT EXISTS bio_version INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS public.family_bio_changes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    bio_id UUID NOT NULL REFERENCES public.family_bios(id) ON DELETE CASCADE,
    base_version INTEGER NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('publish', 'edit', 'remove')),
    proposed JSONB NOT NULL,
    submitted_by UUID NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    reviewed_by UUID,
    reviewed_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS family_bio_single_pending_change
    ON public.family_bio_changes(bio_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS public.family_bio_revisions (
    bio_id UUID NOT NULL REFERENCES public.family_bios(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    snapshot JSONB NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('initial', 'publish', 'edit', 'remove', 'restore')),
    actor_id UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (bio_id, version)
);
ALTER TABLE public.family_bio_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.family_bio_revisions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.family_bio_changes, public.family_bio_revisions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.family_bio_changes TO service_role;
GRANT SELECT, INSERT ON public.family_bio_revisions TO service_role;

INSERT INTO public.family_bio_revisions(bio_id, version, snapshot, action, actor_id, created_at)
SELECT b.id, b.bio_version, to_jsonb(b), 'initial', b.user_id, COALESCE(b.created_at, now())
FROM public.family_bios b WHERE b.bio_status = 'published'
ON CONFLICT (bio_id, version) DO NOTHING;

-- Capture new submissions atomically with the bio. Existing published inserts
-- can still be recorded as version one.
CREATE OR REPLACE FUNCTION public.capture_family_bio_insert()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    IF NEW.bio_status = 'pending' THEN
        INSERT INTO public.family_bio_changes(bio_id, base_version, action, proposed, submitted_by)
        VALUES (NEW.id, NEW.bio_version, 'publish', to_jsonb(NEW), NEW.user_id);
    ELSIF NEW.bio_status = 'published' THEN
        INSERT INTO public.family_bio_revisions(bio_id, version, snapshot, action, actor_id)
        VALUES (NEW.id, NEW.bio_version, to_jsonb(NEW), 'initial', NEW.user_id);
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS capture_family_bio_insert ON public.family_bios;
CREATE TRIGGER capture_family_bio_insert
    AFTER INSERT ON public.family_bios FOR EACH ROW EXECUTE FUNCTION public.capture_family_bio_insert();

-- All operations lock the same bio row so edits cannot be queued against a stale
-- version or approved twice. The API checks the actor's family role first.
CREATE OR REPLACE FUNCTION public.change_family_bio(
    p_family UUID, p_bio UUID, p_actor UUID, p_action TEXT, p_version INTEGER,
    p_payload JSONB, p_change UUID
)
RETURNS JSONB LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    bio public.family_bios%ROWTYPE;
    pending public.family_bio_changes%ROWTYPE;
    chosen JSONB;
    action_name TEXT;
    new_status TEXT;
    next_chapter UUID;
BEGIN
    SELECT * INTO bio FROM public.family_bios WHERE id = p_bio AND family_space_id = p_family FOR UPDATE;
    IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'Bio not found.'; END IF;

    IF p_action IN ('edit', 'remove') THEN
        IF bio.bio_status <> 'published' OR bio.bio_version IS DISTINCT FROM p_version THEN
            RAISE SQLSTATE 'PT409' USING MESSAGE = 'The bio changed. Reload it and try again.';
        END IF;
        IF EXISTS (SELECT 1 FROM public.family_bio_changes WHERE bio_id = bio.id AND status = 'pending') THEN
            RAISE SQLSTATE 'PT409' USING MESSAGE = 'A change is already waiting for review.';
        END IF;
        INSERT INTO public.family_bio_changes(bio_id, base_version, action, proposed, submitted_by)
        VALUES (bio.id, bio.bio_version, p_action, COALESCE(p_payload, '{}'::jsonb), p_actor);
        RETURN to_jsonb(bio);
    END IF;

    IF p_action IN ('approve', 'reject') THEN
        SELECT * INTO pending FROM public.family_bio_changes WHERE id = p_change AND bio_id = bio.id FOR UPDATE;
        IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'Request not found.'; END IF;
        IF pending.status <> 'pending' OR pending.base_version <> bio.bio_version THEN
            RAISE SQLSTATE 'PT409' USING MESSAGE = 'This request was already reviewed or the bio changed.';
        END IF;
        UPDATE public.family_bio_changes
        SET status = CASE WHEN p_action = 'approve' THEN 'approved' ELSE 'rejected' END,
            reviewed_by = p_actor, reviewed_at = now()
        WHERE id = pending.id;
        IF p_action = 'reject' THEN
            IF pending.action = 'publish' THEN
                UPDATE public.family_bios SET bio_status = 'rejected' WHERE id = bio.id RETURNING * INTO bio;
            END IF;
            RETURN to_jsonb(bio);
        END IF;
        action_name := pending.action;
        new_status := CASE WHEN pending.action = 'remove' THEN 'removed' ELSE 'published' END;
        chosen := to_jsonb(bio) || pending.proposed;
    ELSIF p_action = 'restore' THEN
        IF bio.bio_version IS DISTINCT FROM (p_payload->>'expected_version')::INTEGER OR p_version = bio.bio_version OR
            EXISTS (SELECT 1 FROM public.family_bio_changes WHERE bio_id = bio.id AND status = 'pending') THEN
            RAISE SQLSTATE 'PT409' USING MESSAGE = 'Reload the bio and review any pending requests before restoring.';
        END IF;
        SELECT snapshot INTO chosen FROM public.family_bio_revisions WHERE bio_id = bio.id AND version = p_version;
        IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'Revision not found.'; END IF;
        IF chosen->>'bio_status' <> 'published' THEN
            RAISE SQLSTATE 'PT400' USING MESSAGE = 'Select a published revision to restore.';
        END IF;
        action_name := 'restore';
        new_status := 'published';
    ELSE
        RAISE SQLSTATE 'PT400' USING MESSAGE = 'Invalid bio action.';
    END IF;

    SELECT id INTO next_chapter FROM public.family_history
    WHERE id = (chosen->>'next_chapter_id')::UUID AND family_space_id = p_family;

    UPDATE public.family_bios SET
        title = chosen->>'title', location = chosen->>'location', content = chosen->>'content',
        bio_date = (chosen->>'bio_date')::DATE, bio_period = chosen->>'bio_period',
        next_chapter_id = next_chapter, cover_image_url = chosen->>'cover_image_url',
        gallery_urls = chosen->'gallery_urls', bio_status = new_status, bio_version = bio.bio_version + 1
    WHERE id = bio.id RETURNING * INTO bio;

    INSERT INTO public.family_bio_revisions(bio_id, version, snapshot, action, actor_id)
    VALUES (bio.id, bio.bio_version, to_jsonb(bio), action_name, p_actor);
    RETURN to_jsonb(bio);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.change_family_bio(UUID, UUID, UUID, TEXT, INTEGER, JSONB, UUID)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.change_family_bio(UUID, UUID, UUID, TEXT, INTEGER, JSONB, UUID)
    TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
