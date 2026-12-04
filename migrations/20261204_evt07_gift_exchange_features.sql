-- EVT-07: additive gift-exchange configuration, proof and relayed messaging.
-- Safe for existing rows: all new settings are nullable or have a conservative default.

ALTER TABLE public.events
  ADD COLUMN IF NOT EXISTS gift_budget_min NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS gift_budget_max NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS delivery_mode TEXT,
  ADD COLUMN IF NOT EXISTS gift_allow_redraw BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS gift_invite_code TEXT,
  ADD COLUMN IF NOT EXISTS gift_kcc_budget NUMERIC(12, 2);

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'events_gift_delivery_mode_check'
  ) THEN
    ALTER TABLE public.events
      ADD CONSTRAINT events_gift_delivery_mode_check
      CHECK (delivery_mode IS NULL OR delivery_mode IN ('online', 'mail', 'digital'));
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'events_gift_budget_nonnegative_check') THEN
    ALTER TABLE public.events ADD CONSTRAINT events_gift_budget_nonnegative_check
      CHECK ((gift_budget_min IS NULL OR gift_budget_min >= 0)
        AND (gift_budget_max IS NULL OR gift_budget_max >= 0)
        AND (gift_kcc_budget IS NULL OR gift_kcc_budget >= 0));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'events_gift_budget_range_check') THEN
    ALTER TABLE public.events ADD CONSTRAINT events_gift_budget_range_check
      CHECK (gift_budget_min IS NULL OR gift_budget_max IS NULL OR gift_budget_min <= gift_budget_max);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS events_gift_invite_code_unique
  ON public.events (gift_invite_code)
  WHERE gift_invite_code IS NOT NULL;

ALTER TABLE public.gift_exchange_participants
  ADD COLUMN IF NOT EXISTS gift_proof_url TEXT,
  ADD COLUMN IF NOT EXISTS gift_proof_uploaded_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS public.gift_exchange_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  sender_user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  recipient_user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  message TEXT NOT NULL CHECK (char_length(message) BETWEEN 1 AND 2000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT TIMEZONE('utc', NOW())
);

CREATE INDEX IF NOT EXISTS gift_exchange_messages_thread_idx
  ON public.gift_exchange_messages (event_id, sender_user_id, recipient_user_id, created_at);

CREATE TABLE IF NOT EXISTS public.gift_exchange_audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  actor_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT TIMEZONE('utc', NOW())
);

CREATE INDEX IF NOT EXISTS gift_exchange_audit_event_idx
  ON public.gift_exchange_audit_log (event_id, created_at DESC);

COMMENT ON COLUMN public.events.gift_kcc_budget IS
  'Informational KCC gift budget only. No KCC debit is performed by Kincore.';
COMMENT ON COLUMN public.gift_exchange_participants.gift_proof_url IS
  'Object path in the private gift-proofs storage bucket; this is not a public URL.';

ALTER TABLE public.gift_exchange_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gift_exchange_audit_log ENABLE ROW LEVEL SECURITY;
