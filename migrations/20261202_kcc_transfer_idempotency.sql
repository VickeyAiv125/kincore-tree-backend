-- Make local KCC transfer mirrors unique per user and client idempotency key.
-- This migration is provided for review and must be applied separately.
CREATE UNIQUE INDEX IF NOT EXISTS idx_kcc_ledger_client_transfer_idempotency
    ON public.kcc_ledger (user_id, external_reference)
    WHERE type = 'transfer'
      AND external_reference LIKE 'client-transfer:%';
