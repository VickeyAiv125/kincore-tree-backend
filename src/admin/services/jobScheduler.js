import cronParser from 'cron-parser';

// Construction/import has no side effects; backend startup explicitly starts polling.
export class JobScheduler {
    constructor({ client, registerWorker, enabled = () => process.env.RUN_BACKGROUND_JOBS !== 'false',
        setIntervalFn = setInterval, clearIntervalFn = clearInterval, now = () => new Date() }) {
        Object.assign(this, { client, registerWorker, enabled, setIntervalFn, clearIntervalFn, now });
        this.workerId = null;
        this.pollingInterval = null;
        this.startPromise = null;
        this.started = false;
        this.isPolling = false;
        this.maxConcurrentJobs = 1;
        this.pollIntervalSeconds = 60;
        this.currentPollInterval = 60;
        this.loadAlertThreshold = 75;
        this.activeJobsCount = 0;
    }

    async start() {
        if (!this.enabled()) return false;
        if (this.startPromise) return this.startPromise;
        if (this.started) return true;
        this.started = true;
        this.startPromise = (async () => {
            try {
                this.workerId = await this.registerWorker();
                if (!this.workerId) throw new Error('Worker registration did not return an ID');
                await this.loadConfigs();
                if (!this.started) return false;
                this.resetPollingInterval();
                console.log('[jobsEngine] Scheduler started; polling every ' + this.pollIntervalSeconds + 's (UTC schedules)');
                await this.pollScheduledJobs();
                return true;
            } catch (error) {
                this.stop();
                throw error;
            }
        })();
        try { return await this.startPromise; } finally { this.startPromise = null; }
    }

    stop() {
        this.started = false;
        if (this.pollingInterval !== null) this.clearIntervalFn(this.pollingInterval);
        this.pollingInterval = null;
    }

    resetPollingInterval() {
        if (this.pollingInterval !== null) this.clearIntervalFn(this.pollingInterval);
        this.currentPollInterval = this.pollIntervalSeconds;
        this.pollingInterval = this.setIntervalFn(() => this.pollScheduledJobs(), this.pollIntervalSeconds * 1000);
    }

    async loadConfigs() {
        const { data, error } = await this.client.from('system_configs').select('*')
            .in('key', ['max_concurrent_jobs', 'poll_interval_seconds', 'load_alert_threshold']);
        if (error) throw new Error('Scheduler config read failed: ' + error.message);
        const configs = Object.fromEntries((data || []).map(row => [row.key, row.value]));
        const positive = (value, fallback) => {
            const parsed = parseInt(value, 10);
            return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
        };
        this.maxConcurrentJobs = positive(configs.max_concurrent_jobs, 1);
        this.pollIntervalSeconds = positive(configs.poll_interval_seconds, 60);
        this.loadAlertThreshold = positive(configs.load_alert_threshold, 75);
        if (this.pollingInterval !== null && this.currentPollInterval !== this.pollIntervalSeconds) this.resetPollingInterval();
    }

    async pollScheduledJobs() {
        if (!this.started || !this.enabled() || this.isPolling) return;
        this.isPolling = true;
        try {
            await this.loadConfigs();
            const now = this.now();
            const { data: dueJobs, error } = await this.client.from('background_jobs')
                .select('id,schedule_cron,schedule,next_run')
                .eq('is_enabled', true)
                .not('status', 'in', '(running,queued,paused,cancelled)')
                .or('next_run.is.null,next_run.lte.' + now.toISOString());
            if (error) throw new Error('Scheduler due-job query failed: ' + error.message);
            for (const job of dueJobs || []) {
                const cron = String(job.schedule_cron || job.schedule || '').trim();
                if (!cron) continue;
                let nextRun;
                try {
                    nextRun = cronParser.CronExpressionParser.parse(cron, { currentDate: now, tz: 'UTC' })
                        .next().toDate().toISOString();
                } catch {
                    if (job.schedule_cron) console.error('[jobsEngine] Invalid cron for ' + job.id + ': ' + cron);
                    continue; // Legacy manual jobs have text schedules and no cron.
                }
                const updates = { next_run: nextRun };
                if (job.next_run) updates.status = 'queued'; // Empty dates initialize in the future.
                let update = this.client.from('background_jobs').update(updates)
                    .eq('id', job.id).eq('is_enabled', true)
                    .not('status', 'in', '(running,queued,paused,cancelled)');
                // Compare-and-set: a second poller cannot requeue a job already claimed.
                update = job.next_run ? update.eq('next_run', job.next_run) : update.is('next_run', null);
                const { error: updateError } = await update;
                if (updateError) throw new Error('Scheduler queue update failed: ' + updateError.message);
            }
            while (this.started && this.enabled() && this.activeJobsCount < this.maxConcurrentJobs) {
                const { data: job, error: claimError } = await this.client.rpc('claim_next_job', { p_worker_id: this.workerId });
                if (claimError) throw new Error('Scheduler claim_next_job failed: ' + claimError.message);
                if (!job) break;
                if (Array.isArray(job) || !job.id) throw new Error('claim_next_job must return one JSON object or null');
                this.activeJobsCount++;
                this.executeScheduledJob(job).catch(error => console.error('[jobsEngine] Execution failed:', error));
            }
        } catch (error) {
            console.error('[jobsEngine] Polling failed:', error.message);
        } finally {
            this.isPolling = false;
        }
    }
}
