-- Apply to the intended UAT project BEFORE deploying scheduler startup code.
-- Additive: does not seed, delete, enable, or reset existing jobs/schedules.
BEGIN;

ALTER TABLE public.background_jobs
    ADD COLUMN IF NOT EXISTS priority INTEGER DEFAULT 50,
    ADD COLUMN IF NOT EXISTS timeout_limit INTEGER DEFAULT 300000;

CREATE INDEX IF NOT EXISTS background_jobs_queued_priority_idx
    ON public.background_jobs (priority DESC, created_at, id)
    WHERE status = 'queued' AND is_enabled = true;

-- JSON object (not SETOF/array) matches the backend RPC consumer.
CREATE OR REPLACE FUNCTION public.claim_next_job(p_worker_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
    claimed public.background_jobs%ROWTYPE;
BEGIN
    IF p_worker_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM public.system_workers WHERE id = p_worker_id
    ) THEN
        RAISE EXCEPTION 'A registered worker is required' USING ERRCODE = '22023';
    END IF;

    SELECT j.* INTO claimed
    FROM public.background_jobs AS j
    WHERE j.status = 'queued' AND j.is_enabled = true
    ORDER BY j.priority DESC NULLS LAST, j.created_at, j.id
    LIMIT 1
    FOR UPDATE SKIP LOCKED;

    IF NOT FOUND THEN RETURN NULL; END IF;

    UPDATE public.background_jobs
    SET status = 'running', last_run = now(),
        failure_reason = NULL, updated_at = now()
    WHERE id = claimed.id
    RETURNING * INTO claimed;

    UPDATE public.system_workers
    SET current_job_id = claimed.id, updated_at = now()
    WHERE id = p_worker_id;

    RETURN to_jsonb(claimed);
END;
$function$;

-- Only the trusted backend service role may claim work.
REVOKE ALL ON FUNCTION public.claim_next_job(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_next_job(UUID) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
