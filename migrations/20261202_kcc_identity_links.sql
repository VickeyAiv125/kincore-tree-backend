-- One Kincore profile maps to one immutable KCC identity.
CREATE TABLE IF NOT EXISTS public.kcc_identity_links (
    kincore_user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
    kcc_user_id uuid NOT NULL UNIQUE,
    wallet_id text,
    linked_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.kcc_identity_links ENABLE ROW LEVEL SECURITY;
