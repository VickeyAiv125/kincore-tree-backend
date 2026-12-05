import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

// Optional local SQL harness. Set PGLITE_MODULE_PATH to an installed PGlite entry.
// This test never connects to Supabase or reads environment/database credentials.
test('scheduler migration: replay, claims, defaults, and service-role permissions', {
    skip: !process.env.PGLITE_MODULE_PATH,
}, async () => {
    const { PGlite } = await import(pathToFileURL(process.env.PGLITE_MODULE_PATH).href);
    const db = new PGlite();
    try {
        await db.exec(`
            CREATE ROLE anon;
            CREATE ROLE authenticated;
            CREATE ROLE service_role;
            CREATE TABLE public.background_jobs (
                id text PRIMARY KEY, status text DEFAULT 'idle', is_enabled boolean DEFAULT true,
                last_run timestamptz, failure_reason text,
                created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
            );
            CREATE TABLE public.system_workers (
                id uuid PRIMARY KEY, current_job_id text, updated_at timestamptz DEFAULT now()
            );
            INSERT INTO public.system_workers(id) VALUES ('10000000-0000-4000-8000-000000000001');
            INSERT INTO public.background_jobs(id) VALUES ('existing');
        `);
        const sql = await readFile(new URL('../migrations/20261205_devops_scheduler_claim.sql', import.meta.url), 'utf8');
        await db.exec(sql);
        await db.exec(sql); // Reapplying after the user already added columns is safe.
        let rows = (await db.query('SELECT * FROM public.background_jobs')).rows;
        assert.equal(rows.length, 1);
        assert.equal(rows[0].status, 'idle');
        assert.equal(rows[0].priority, 50);
        assert.equal(rows[0].timeout_limit, 300000);

        await db.exec(`
            GRANT USAGE ON SCHEMA public TO service_role;
            GRANT SELECT, UPDATE ON public.background_jobs, public.system_workers TO service_role;
            INSERT INTO public.background_jobs(id,status,priority) VALUES
                ('low','queued',1), ('high','queued',99), ('paused','paused',999);
            INSERT INTO public.background_jobs(id,status,is_enabled,priority)
                VALUES ('disabled','queued',false,1000);
        `);
        const permissions = (await db.query(`
            SELECT has_function_privilege('anon','public.claim_next_job(uuid)','EXECUTE') AS anon,
                   has_function_privilege('authenticated','public.claim_next_job(uuid)','EXECUTE') AS authenticated,
                   has_function_privilege('service_role','public.claim_next_job(uuid)','EXECUTE') AS service_role
        `)).rows[0];
        assert.deepEqual(permissions, { anon: false, authenticated: false, service_role: true });
        await db.exec('SET ROLE anon');
        await assert.rejects(db.query("SELECT public.claim_next_job('10000000-0000-4000-8000-000000000001')"), /permission denied/);
        await db.exec('RESET ROLE; SET ROLE service_role');
        const claim = async () => (await db.query("SELECT public.claim_next_job('10000000-0000-4000-8000-000000000001') AS job")).rows[0].job;
        const high = await claim();
        assert.equal(high.id, 'high');
        assert.equal(high.status, 'running');
        assert.ok(high.last_run);
        assert.equal((await claim()).id, 'low');
        assert.equal(await claim(), null); // running/disabled/paused/idle cannot be claimed again.
        await assert.rejects(db.query("SELECT public.claim_next_job('20000000-0000-4000-8000-000000000002')"), /registered worker/);
        await db.exec('RESET ROLE');
        rows = (await db.query('SELECT id,status FROM public.background_jobs ORDER BY id')).rows;
        assert.equal(rows.find(row => row.id === 'existing').status, 'idle');
        assert.equal(rows.find(row => row.id === 'disabled').status, 'queued');
        assert.equal(rows.find(row => row.id === 'paused').status, 'paused');
    } finally { await db.close(); }
});
