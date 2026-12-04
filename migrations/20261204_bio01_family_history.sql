BEGIN;

ALTER TABLE public.family_history
    ADD COLUMN IF NOT EXISTS title_zh VARCHAR(255),
    ADD COLUMN IF NOT EXISTS content_zh TEXT,
    ADD COLUMN IF NOT EXISTS history_version INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS history_created_by UUID;

CREATE TABLE IF NOT EXISTS public.family_history_suggestions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    chapter_id UUID NOT NULL REFERENCES public.family_history(id) ON DELETE CASCADE,
    base_version INTEGER NOT NULL,
    submitted_by UUID NOT NULL,
    proposed JSONB NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    reviewed_by UUID,
    reviewed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS family_history_suggestions_chapter_idx
    ON public.family_history_suggestions(chapter_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.family_history_revisions (
    chapter_id UUID NOT NULL REFERENCES public.family_history(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    snapshot JSONB NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('initial', 'approval', 'restore')),
    author_id UUID,
    source_version INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (chapter_id, version)
);

ALTER TABLE public.family_history_suggestions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.family_history_revisions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.family_history_suggestions, public.family_history_revisions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.family_history_suggestions TO service_role;
GRANT SELECT, INSERT ON public.family_history_revisions TO service_role;

CREATE OR REPLACE FUNCTION public.capture_initial_family_history_revision()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    INSERT INTO public.family_history_revisions(chapter_id, version, snapshot, action, author_id, created_at)
    VALUES (NEW.id, NEW.history_version, jsonb_build_object(
        'title', NEW.title, 'content', NEW.content, 'title_zh', NEW.title_zh, 'content_zh', NEW.content_zh
    ), 'initial', NEW.history_created_by, COALESCE(NEW.created_at, now()));
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS capture_initial_family_history_revision ON public.family_history;
CREATE TRIGGER capture_initial_family_history_revision
    AFTER INSERT ON public.family_history FOR EACH ROW
    EXECUTE FUNCTION public.capture_initial_family_history_revision();

INSERT INTO public.family_history_revisions(chapter_id, version, snapshot, action, created_at)
SELECT id, history_version, jsonb_build_object(
    'title', title, 'content', content, 'title_zh', title_zh, 'content_zh', content_zh
), 'initial', COALESCE(created_at, now())
FROM public.family_history
ON CONFLICT (chapter_id, version) DO NOTHING;

-- The API checks scoped admin access. Only its service role can call this function.
CREATE OR REPLACE FUNCTION public.apply_family_history_change(
    p_family UUID, p_chapter UUID, p_actor UUID, p_action TEXT, p_suggestion UUID,
    p_target_version INTEGER, p_expected_version INTEGER
)
RETURNS INTEGER LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    chapter public.family_history%ROWTYPE;
    suggestion public.family_history_suggestions%ROWTYPE;
    next_snapshot JSONB;
    next_version INTEGER;
BEGIN
    SELECT * INTO chapter FROM public.family_history
    WHERE id = p_chapter AND family_space_id = p_family FOR UPDATE;
    IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'Chapter not found.'; END IF;

    IF p_action IN ('approve', 'reject') THEN
        SELECT * INTO suggestion FROM public.family_history_suggestions
        WHERE id = p_suggestion AND chapter_id = chapter.id FOR UPDATE;
        IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'Suggestion not found.'; END IF;
        IF suggestion.status <> 'pending' THEN
            RAISE SQLSTATE 'PT409' USING MESSAGE = 'This suggestion has already been reviewed.';
        END IF;
        IF p_action = 'reject' THEN
            UPDATE public.family_history_suggestions
            SET status = 'rejected', reviewed_by = p_actor, reviewed_at = now()
            WHERE id = suggestion.id;
            RETURN chapter.history_version;
        END IF;
        IF suggestion.base_version <> chapter.history_version THEN
            RAISE SQLSTATE 'PT409' USING MESSAGE = 'The chapter changed. Reject this suggestion and ask for a new one.';
        END IF;
        next_snapshot := suggestion.proposed;
    ELSIF p_action = 'restore' THEN
        IF p_expected_version IS DISTINCT FROM chapter.history_version THEN
            RAISE SQLSTATE 'PT409' USING MESSAGE = 'The chapter changed. Reload it before restoring a revision.';
        END IF;
        IF p_target_version = chapter.history_version THEN
            RAISE SQLSTATE 'PT409' USING MESSAGE = 'This revision is already published.';
        END IF;
        SELECT snapshot INTO next_snapshot FROM public.family_history_revisions
        WHERE chapter_id = chapter.id AND version = p_target_version;
        IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'Revision not found.'; END IF;
    ELSE
        RAISE SQLSTATE 'PT400' USING MESSAGE = 'Invalid history action.';
    END IF;

    next_version := chapter.history_version + 1;
    UPDATE public.family_history SET
        title = next_snapshot->>'title', content = next_snapshot->>'content',
        title_zh = next_snapshot->>'title_zh', content_zh = next_snapshot->>'content_zh',
        history_version = next_version
    WHERE id = chapter.id;

    INSERT INTO public.family_history_revisions(chapter_id, version, snapshot, action, author_id, source_version)
    VALUES (chapter.id, next_version, next_snapshot,
        CASE WHEN p_action = 'approve' THEN 'approval' ELSE 'restore' END,
        p_actor, CASE WHEN p_action = 'restore' THEN p_target_version ELSE suggestion.base_version END);

    IF p_action = 'approve' THEN
        UPDATE public.family_history_suggestions
        SET status = 'approved', reviewed_by = p_actor, reviewed_at = now()
        WHERE id = suggestion.id;
    END IF;
    RETURN next_version;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.apply_family_history_change(UUID, UUID, UUID, TEXT, UUID, INTEGER, INTEGER)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_family_history_change(UUID, UUID, UUID, TEXT, UUID, INTEGER, INTEGER)
    TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
