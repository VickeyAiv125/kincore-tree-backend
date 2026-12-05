BEGIN;

-- Stores short-lived, single-use tree WebView handoff codes. The Supabase
-- access token is encrypted by the backend and is never stored in plaintext.
CREATE TABLE IF NOT EXISTS public.tree_webview_auth_codes (
    code_hash TEXT PRIMARY KEY CHECK (code_hash ~ '^[a-f0-9]{64}$'),
    user_id UUID NOT NULL,
    family_space_id UUID NOT NULL,
    token_ciphertext TEXT NOT NULL,
    token_iv TEXT NOT NULL,
    token_auth_tag TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS tree_webview_auth_codes_expires_at_idx
    ON public.tree_webview_auth_codes (expires_at);

ALTER TABLE public.tree_webview_auth_codes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tree_webview_auth_codes FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON public.tree_webview_auth_codes TO service_role;

COMMIT;
