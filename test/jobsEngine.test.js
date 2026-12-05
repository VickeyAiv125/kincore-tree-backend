import test from 'node:test';
import assert from 'node:assert/strict';

// No live credentials or requests: import clients with dummy configuration,
// then inject a fully fake client for every execution below.
process.env.SUPABASE_URL = 'http://127.0.0.1:1';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_isolated_test';
process.env.SUPABASE_ANON_KEY = 'isolated-anon-key';
const { JobsEngine, default: singleton } = await import('../src/admin/services/jobsEngine.js');

function fixture(uploadError = null) {
    const updates = [];
    let deletes = 0;
    const client = {
        from(table) {
            let value;
            const query = {
                select() { return this; }, lt() { return this; }, in() { return this; }, eq() { return this; },
                update(data) { value = data; updates.push({ table, data }); return this; },
                delete() { deletes++; return this; },
                then(resolve, reject) {
                    const data = table === 'audit_logs' && !value ? [{ id: 'old-log' }] : [];
                    return Promise.resolve({ data, error: null }).then(resolve, reject);
                },
            };
            return query;
        },
        storage: { from() { return { upload: async () => ({ error: uploadError }) }; } },
    };
    const engine = new JobsEngine({ client, registerWorker: async () => 'fake-worker' });
    engine.workerId = 'fake-worker';
    engine.activeJobsCount = 1;
    return { engine, updates, deletes: () => deletes };
}

test('importing the engine does not register workers or start polling', () => {
    assert.equal(singleton.started, false);
    assert.equal(singleton.workerId, null);
    assert.equal(singleton.pollingInterval, null);
});

test('failed audit archive upload preserves source logs and records a failed job', async () => {
    const f = fixture({ message: 'bucket unavailable' });
    await f.engine.executeScheduledJob({ id: 'JOB-AUDIT', retry_count: 2 });
    assert.equal(f.deletes(), 0);
    const result = f.updates.find(row => row.table === 'background_jobs');
    assert.equal(result.data.status, 'failed');
    assert.equal(result.data.retry_count, 3);
    assert.match(result.data.failure_reason, /original logs retained/);
    assert.equal(f.engine.activeJobsCount, 0);
});

test('legacy lowercase audit ID executes the handler and deletes only after upload succeeds', async () => {
    const f = fixture();
    await f.engine.executeScheduledJob({ id: 'job-audit', success_count: 3 });
    assert.equal(f.deletes(), 1);
    const result = f.updates.find(row => row.table === 'background_jobs');
    assert.equal(result.data.status, 'success');
    assert.equal(result.data.success_count, 4);
    assert.equal(result.data.failure_reason, null);
});

test('unimplemented scheduled handlers fail explicitly instead of reporting fake success', async () => {
    const f = fixture();
    await f.engine.executeScheduledJob({ id: 'JOB-MALL-SYNC' });
    const result = f.updates.find(row => row.table === 'background_jobs');
    assert.equal(result.data.status, 'failed');
    assert.match(result.data.failure_reason, /not implemented/);
});

test('schedule persistence propagates database errors to API caller', async () => {
    const client = { from: () => ({ update: () => ({ eq: async () => ({ error: { message: 'column missing' } }) }) }) };
    const engine = new JobsEngine({ client });
    await assert.rejects(engine.updateSchedule('JOB-STORAGE', { priority: 50 }), /column missing/);
});
