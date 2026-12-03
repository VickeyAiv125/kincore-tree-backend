-- Add per-profile-field privacy preferences without removing the legacy
-- profile-wide search_visibility setting.
ALTER TABLE public.user_privacy_settings
    ADD COLUMN IF NOT EXISTS field_visibility jsonb NOT NULL DEFAULT '{}'::jsonb;
