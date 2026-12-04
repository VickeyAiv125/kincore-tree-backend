BEGIN;

-- A text story uses text_content and does not need a media object.
ALTER TABLE public.stories ALTER COLUMN media_url DROP NOT NULL;

NOTIFY pgrst, 'reload schema';
COMMIT;
