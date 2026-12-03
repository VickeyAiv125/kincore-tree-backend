-- Profile timeline entries are stored separately from family events and memories.
-- Existing event and media records remain untouched.
CREATE TABLE IF NOT EXISTS public.profile_timeline_entries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    family_space_id UUID NOT NULL REFERENCES public.family_spaces(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    person_id UUID REFERENCES public.persons(id) ON DELETE SET NULL,
    event_type VARCHAR(100) NOT NULL,
    start_date DATE NOT NULL,
    end_date DATE,
    description TEXT,
    attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT TIMEZONE('utc', NOW()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT TIMEZONE('utc', NOW()),
    deleted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_profile_timeline_user_space_date
    ON public.profile_timeline_entries (user_id, family_space_id, start_date)
    WHERE deleted_at IS NULL;
