import test from 'node:test';
import assert from 'node:assert/strict';
import { JobScheduler } from '../src/admin/services/jobScheduler.js';

const now = new Date('2026-12-05T12:00:00Z');
const due = (id, extra = {}) => ({ id, status: 'idle', is_enabled: true, schedule: 'Every minute',
    schedule_cron: '* * * * *', next_run: '2026-12-05T11:59:00Z', ...extra });

function fixture(rows = [], configs = []) {
    const jobs = structuredClone(rows);
    const timers = new Map();
    let registrations = 0;
    let queries = 0;
    let claims = 0;
    const executed = [];
    const client = {
        from(table) {
            queries++;
            const filters = [];
            let updates;
            const query = {
                select() { return this; },
                in() { return this; },
                eq(key, value) { filters.push(row => row[key] === value); return this; },
                is(key, value) { filters.push(row => row[key] == value); return this; },
                not(key, operator, values) {
                    filters.push(row => !values.slice(1, -1).split(',').includes(row[key]));
                    return this;
                },
                or() {
                    filters.push(row => row.next_run == null || new Date(row.next_run) <= now);
                    return this;
                },
                update(value) { updates = value; return this; },
                then(resolve, reject) {
                    if (updates && client.beforeUpdate) client.beforeUpdate();
                    const result = table === 'system_configs' ? configs : jobs.filter(row => filters.every(fn => fn(row)));
                    if (updates) result.forEach(row => Object.assign(row, updates));
                    return Promise.resolve({ data: structuredClone(result), error: null }).then(resolve, reject);
                },
            };
            return query;
        },
        async rpc(name, args) {
            assert.equal(name, 'claim_next_job');
            assert.equal(args.p_worker_id, 'registered-worker');
            claims++;
            const job = jobs.find(row => row.status === 'queued' && row.is_enabled);
            if (!job) return { data: null, error: null };
            job.status = 'running';
            return { data: structuredClone(job), error: null };
        },
    };
    const scheduler = new JobScheduler({
        client, now: () => now,
        registerWorker: async () => { registrations++; return 'registered-worker'; },
        setIntervalFn(fn, ms) { const timer = { fn, ms }; timers.set(timer, timer); return timer; },
        clearIntervalFn(timer) { timers.delete(timer); },
    });
    scheduler.executeScheduledJob = async job => {
        executed.push(job.id);
        jobs.find(row => row.id === job.id).status = 'success';
        scheduler.activeJobsCount--;
    };
    return { scheduler, client, jobs, timers, configs, executed,
        registrations: () => registrations, queries: () => queries, claims: () => claims };
}

test('construction is inert; concurrent/repeated starts register and create one timer', async () => {
    const f = fixture();
    assert.equal(f.queries(), 0);
    assert.equal(f.registrations(), 0);
    await Promise.all([f.scheduler.start(), f.scheduler.start()]);
    await f.scheduler.start();
    assert.equal(f.registrations(), 1);
    assert.equal(f.timers.size, 1);
    f.scheduler.stop();
    assert.equal(f.timers.size, 0);
});

test('disabled background jobs never register, poll, or create timers', async () => {
    const f = fixture([due('JOB-STORAGE')]);
    f.scheduler.enabled = () => false;
    assert.equal(await f.scheduler.start(), false);
    await f.scheduler.pollScheduledJobs();
    assert.equal(f.queries(), 0);
    assert.equal(f.claims(), 0);
    assert.equal(f.registrations(), 0);
});

test('worker registration failure does not fabricate an ID and startup can retry', async () => {
    const f = fixture();
    f.scheduler.registerWorker = async () => { throw new Error('Registration failed'); };
    await assert.rejects(f.scheduler.start(), /Registration failed/);
    assert.equal(f.timers.size, 0);
    assert.equal(f.scheduler.workerId, null);
    f.scheduler.registerWorker = async () => 'registered-worker';
    await f.scheduler.start();
    assert.equal(f.timers.size, 1);
    f.scheduler.stop();
});

test('cron field takes precedence over human-readable schedule and executes due job', async () => {
    const f = fixture([due('JOB-STORAGE')]);
    await f.scheduler.start();
    assert.deepEqual(f.executed, ['JOB-STORAGE']);
    assert.equal(f.jobs[0].next_run, '2026-12-05T12:01:00.000Z');
    f.scheduler.stop();
});

test('empty next_run initializes future cron without executing; manual rows stay manual', async () => {
    const f = fixture([
        due('scheduled', { next_run: null }),
        due('manual', { next_run: null, schedule_cron: null, schedule: 'Manual / On Demand' }),
    ]);
    await f.scheduler.start();
    assert.deepEqual(f.executed, []);
    assert.equal(f.jobs[0].next_run, '2026-12-05T12:01:00.000Z');
    assert.equal(f.jobs[0].status, 'idle');
    assert.equal(f.jobs[1].next_run, null);
    f.scheduler.stop();
});

test('disabled, paused, cancelled, running, and future jobs are not queued', async () => {
    const rows = [
        due('disabled', { is_enabled: false }), due('paused', { status: 'paused' }),
        due('cancelled', { status: 'cancelled' }), due('running', { status: 'running' }),
        due('future', { next_run: '2026-12-06T00:00:00Z' }),
    ];
    const f = fixture(rows);
    await f.scheduler.start();
    assert.deepEqual(f.jobs, rows);
    assert.deepEqual(f.executed, []);
    f.scheduler.stop();
});

test('config changes keep exactly one timer and reject zero/negative polling settings', async () => {
    const f = fixture([], [{ key: 'poll_interval_seconds', value: '5' }]);
    await f.scheduler.start();
    assert.equal([...f.timers.values()][0].ms, 5000);
    f.configs[0].value = '2';
    await f.scheduler.pollScheduledJobs();
    assert.equal(f.timers.size, 1);
    assert.equal([...f.timers.values()][0].ms, 2000);
    f.configs[0].value = '0';
    await f.scheduler.pollScheduledJobs();
    assert.equal([...f.timers.values()][0].ms, 60000);
    f.scheduler.stop();
});

test('claim RPC errors are visible in logs and never reported as an empty queue', async () => {
    const f = fixture();
    f.client.rpc = async () => ({ data: null, error: { message: 'function missing' } });
    const messages = [];
    const original = console.error;
    console.error = (...args) => messages.push(args.join(' '));
    try {
        await f.scheduler.start();
        assert.ok(messages.some(message => message.includes('claim_next_job failed: function missing')));
    } finally { console.error = original; f.scheduler.stop(); }
});

test('active execution respects concurrency limit and overlapping polls are suppressed', async () => {
    const f = fixture([due('first'), due('second')]);
    let finish;
    f.scheduler.executeScheduledJob = job => new Promise(resolve => {
        f.executed.push(job.id);
        finish = () => { f.scheduler.activeJobsCount--; resolve(); };
    });
    await f.scheduler.start();
    assert.equal(f.scheduler.activeJobsCount, 1);
    assert.deepEqual(f.executed, ['first']);
    await Promise.all([f.scheduler.pollScheduledJobs(), f.scheduler.pollScheduledJobs()]);
    assert.deepEqual(f.executed, ['first']);
    finish();
    await f.scheduler.pollScheduledJobs();
    assert.deepEqual(f.executed, ['first', 'second']);
    finish();
    f.scheduler.stop();
});

test('stale polling snapshot cannot requeue a job another worker already claimed', async () => {
    const f = fixture([due('raced')]);
    f.client.beforeUpdate = () => {
        f.jobs[0].status = 'running';
        f.jobs[0].next_run = '2026-12-05T12:01:00.000Z';
        f.client.beforeUpdate = null;
    };
    await f.scheduler.start();
    assert.equal(f.jobs[0].status, 'running');
    assert.deepEqual(f.executed, []);
    f.scheduler.stop();
});

test('blank cron and schedule do not turn a manual job into an every-minute job', async () => {
    const f = fixture([due('manual-empty', { next_run: null, schedule_cron: null, schedule: '' })]);
    await f.scheduler.start();
    assert.equal(f.jobs[0].next_run, null);
    assert.deepEqual(f.executed, []);
    f.scheduler.stop();
});
