-- Kincore records eligibility requests; BigK remains the wallet and balance source.
CREATE TABLE IF NOT EXISTS public.kcc_reward_submissions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES public.users(id),
    family_space_id uuid REFERENCES public.family_spaces(id),
    action_type text NOT NULL,
    source_type text NOT NULL,
    source_id uuid NOT NULL,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    kcc_amount numeric(18, 8),
    bigk_submission_reference text,
    bigk_transaction_reference text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, action_type, source_type, source_id)
);

CREATE INDEX IF NOT EXISTS kcc_reward_submissions_user_created_idx
    ON public.kcc_reward_submissions (user_id, created_at DESC);

ALTER TABLE public.kcc_reward_submissions ENABLE ROW LEVEL SECURITY;
