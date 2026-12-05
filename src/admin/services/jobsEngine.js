import { createClient } from '@supabase/supabase-js';
import os from 'os';
import { JobScheduler } from './jobScheduler.js';
import { ensureWorkerRegistered } from '../../services/workerHeartbeatService.js';

const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

export class JobsEngine extends JobScheduler {
    constructor(options = {}) {
        super({ client: sb, registerWorker: ensureWorkerRegistered, ...options });
    }

    async heartbeat() {
        // Ownership moved to workerHeartbeatService — keep offline cleanup only
        const twoMinsAgo = new Date(Date.now() - 120000).toISOString();
        await this.client.from('system_workers')
            .update({ status: 'offline' })
            .lt('last_heartbeat', twoMinsAgo);
            
        const oneHourAgo = new Date(Date.now() - 3600000).toISOString();
        await this.client.from('system_workers')
            .delete()
            .lt('last_heartbeat', oneHourAgo);
    }

    async getEngineMetrics() {
        const { data: workers } = await this.client.from('system_workers').select('*');
        const activeWorkers = workers?.filter(w => w.status === 'active') || [];
        
        const { data: jobs } = await this.client.from('background_jobs').select('status, last_run_duration, retry_count');
        
        const running = jobs?.filter(j => j.status === 'running').length || 0;
        const failed = jobs?.filter(j => j.retry_count > 0 || j.status === 'failed').length || 0;
        
        let poolStatus = 'Active';
        if (activeWorkers.length === 0) poolStatus = 'Offline';
        else if (failed > 3) poolStatus = 'Degraded';
        else if (running > 10) poolStatus = 'Overloaded';
        
        // Calculate average duration roughly
        let totalMs = 0;
        let count = 0;
        jobs?.forEach(j => {
            if (j.last_run_duration && j.last_run_duration.includes('ms')) {
                totalMs += parseInt(j.last_run_duration);
                count++;
            }
        });
        const avgDuration = count > 0 ? `${Math.round(totalMs / count)}ms` : '0ms';

        return {
            poolStatus,
            activeWorkers: activeWorkers.length,
            totalWorkers: workers?.length || 0,
            queueBacklog: running,
            failedRate: failed,
            averageRuntime: avgDuration
        };
    }

    async getJobs() {
        const { data } = await this.client.from('background_jobs').select('*').order('id', { ascending: true });
        return data || [];
    }

    async triggerJob(jobId, executeCallback) {
        console.log(`[jobsEngine] Starting triggerJob for ${jobId}`);
        // Enqueue and mark running
        const { error: runErr } = await this.client.from('background_jobs').update({
            status: 'running',
            last_run: new Date().toISOString()
        }).eq('id', jobId);
        
        if (runErr) console.error(`[jobsEngine] Error setting running for ${jobId}:`, runErr);

        const startTime = Date.now();
        try {
            console.log(`[jobsEngine] Executing callback for ${jobId}`);
            // Execute the actual logic
            await executeCallback();
            console.log(`[jobsEngine] Callback executed for ${jobId}`);
            
            const durationMs = Date.now() - startTime;
            // Mark success
            await this.client.from('background_jobs').update({
                status: 'success',
                last_run_duration: `${durationMs}ms`,
                failure_reason: null
            }).eq('id', jobId);
            
            // Increment success count using RPC (or just simple update for MVP)
            const { data } = await this.client.from('background_jobs').select('success_count').eq('id', jobId).single();
            await this.client.from('background_jobs').update({ success_count: (data?.success_count || 0) + 1 }).eq('id', jobId);
            
            return { success: true, duration: durationMs };
        } catch (error) {
            const durationMs = Date.now() - startTime;
            
            // Mark failure
            const { data } = await this.client.from('background_jobs').select('retry_count').eq('id', jobId).single();
            await this.client.from('background_jobs').update({
                status: 'failed',
                last_run_duration: `${durationMs}ms`,
                failure_reason: error.message,
                retry_count: (data?.retry_count || 0) + 1
            }).eq('id', jobId);
            
            return { success: false, error: error.message };
        }
    }
    
    async pauseJob(jobId) {
        await this.client.from('background_jobs').update({ status: 'paused', is_enabled: false }).eq('id', jobId);
    }
    
    async resumeJob(jobId) {
        await this.client.from('background_jobs').update({ status: 'idle', is_enabled: true }).eq('id', jobId);
    }
    
    async cancelJob(jobId) {
        await this.client.from('background_jobs').update({ status: 'cancelled' }).eq('id', jobId).eq('status', 'running');
    }
    
    async updateSchedule(jobId, updates) {
        const { error } = await this.client.from('background_jobs').update(updates).eq('id', jobId);
        if (error) throw new Error(error.message);
    }

    async executeScheduledJob(job) {
        const startTime = Date.now();
        try {
            switch (String(job.id).toUpperCase()) {
                case 'JOB-STORAGE': {
                    // Query SUM(size) from media grouped by family_space_id
                    const { data: mediaSizes, error: mediaError } = await this.client.from('media').select('family_space_id, size');
                    if (mediaError && mediaError.code !== 'PGRST116') {
                        // Ignore if table doesn't exist yet in mock env, otherwise throw
                        console.error('[jobsEngine] Media table error:', mediaError);
                    } else if (mediaSizes) {
                        const spaceSizes = {};
                        mediaSizes.forEach(m => {
                            if (!spaceSizes[m.family_space_id]) spaceSizes[m.family_space_id] = 0;
                            spaceSizes[m.family_space_id] += (m.size || 0);
                        });
                        // Update family_spaces
                        for (const [fsId, totalSize] of Object.entries(spaceSizes)) {
                            await this.client.from('family_spaces').update({
                                storage_used_bytes: totalSize
                            }).eq('id', fsId);
                        }
                    }
                    break;
                }
                
                case 'JOB-NOTIFICATION': {
                    // Dispatch simulated SendGrid email, update status to sent
                    const { data: notifications, error: notifError } = await this.client.from('notifications').select('id').eq('status', 'pending');
                    if (notifError && notifError.code !== 'PGRST116') {
                        console.error('[jobsEngine] Notifications error:', notifError);
                    } else if (notifications && notifications.length > 0) {
                        const ids = notifications.map(n => n.id);
                        await this.client.from('notifications').update({ status: 'sent', updated_at: new Date().toISOString() }).in('id', ids);
                    }
                    break;
                }

                case 'JOB-AUDIT': {
                    // Fetch logs > 30 days, upload JSON to Storage, then DELETE from DB
                    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
                    const { data: oldLogs, error: logError } = await this.client.from('audit_logs').select('*').lt('created_at', thirtyDaysAgo);
                    if (logError) throw new Error(logError.message);
                    
                    if (oldLogs && oldLogs.length > 0) {
                        const blob = Buffer.from(JSON.stringify(oldLogs));
                        const filename = `audit_archive_${Date.now()}.json`;
                        // Attempt upload (might fail if bucket doesn't exist yet, we catch it)
                        const { error: uploadError } = await this.client.storage.from('kincore-archives').upload(filename, blob, { contentType: 'application/json' });
                        if (uploadError) throw new Error('Archive upload failed; original logs retained: ' + uploadError.message);
                        
                        // Delete from DB
                        const ids = oldLogs.map(l => l.id);
                        const { error: deleteError } = await this.client.from('audit_logs').delete().in('id', ids);
                        if (deleteError) throw new Error(deleteError.message);
                    }
                    break;
                }

                case 'JOB-BACKUP': {
                    // Query tables, generate JSON blob, upload to Supabase Storage
                    const { data: configs } = await this.client.from('system_configs').select('*');
                    const backupBlob = Buffer.from(JSON.stringify({ configs }));
                    const backupFilename = `db_backup_${Date.now()}.json`;
                    const { error: backupUploadError } = await this.client.storage.from('kincore-backups').upload(backupFilename, backupBlob, { contentType: 'application/json' });
                    if (backupUploadError) {
                        console.warn('[jobsEngine] Backup bucket upload failed:', backupUploadError.message);
                    }
                    break;
                }

                case 'JOB-PDF': {
                    // Use pdfkit to generate PDF, upload to Storage, delete local, query DB to hide minors
                    const fs = await import('fs');
                    const path = await import('path');
                    let PDFDocument;
                    try {
                        PDFDocument = (await import('pdfkit')).default;
                    } catch (e) {
                        throw new Error("pdfkit not installed. Please run 'npm install pdfkit'");
                    }
                    
                    // Query DB to hide minors
                    const { data: users, error: dbError } = await this.client.from('users').select('*').gte('age', 18);
                    
                    const doc = new PDFDocument();
                    const tempPath = path.join(os.tmpdir(), `report_${Date.now()}.pdf`);
                    const stream = fs.createWriteStream(tempPath);
                    doc.pipe(stream);
                    doc.text('Kincore Platform Report (Minors Hidden)');
                    if (users && !dbError) {
                        users.forEach(u => doc.text(`User: ${u.name || u.id}`));
                    }
                    doc.end();
                    
                    await new Promise(resolve => stream.on('finish', resolve));
                    
                    const pdfBuffer = fs.readFileSync(tempPath);
                    const { error: uploadError } = await this.client.storage.from('kincore-reports').upload(`report_${Date.now()}.pdf`, pdfBuffer, { contentType: 'application/pdf' });
                    
                    fs.unlinkSync(tempPath);
                    if (uploadError) console.warn('[jobsEngine] PDF bucket upload failed:', uploadError.message);
                    break;
                }

                case 'JOB-THUMBNAIL': {
                    // Fetch image_raw, process with sharp, re-upload, update DB to image_compressed
                    let sharp;
                    try {
                        sharp = (await import('sharp')).default;
                    } catch (e) {
                        throw new Error("sharp not installed. Please run 'npm install sharp'");
                    }

                    const { data: rawImages, error: rawError } = await this.client.from('media').select('*').eq('type', 'image_raw').limit(10);
                    if (!rawError && rawImages && rawImages.length > 0) {
                        for (const img of rawImages) {
                            if (!img.file_path) continue;
                            const { data: fileData, error: downloadError } = await this.client.storage.from('media').download(img.file_path);
                            if (!downloadError && fileData) {
                                const buffer = Buffer.from(await fileData.arrayBuffer());
                                const compressedBuffer = await sharp(buffer)
                                    .resize(300, 300, { fit: 'inside' })
                                    .webp({ quality: 80 })
                                    .toBuffer();
                                
                                const newPath = img.file_path.replace('_raw', '_compressed') + '.webp';
                                const { error: uploadError } = await this.client.storage.from('media').upload(newPath, compressedBuffer, { contentType: 'image/webp' });
                                
                                if (!uploadError) {
                                    await this.client.from('media').update({ type: 'image_compressed', file_path: newPath }).eq('id', img.id);
                                }
                            }
                        }
                    }
                    break;
                }

                case 'JOB-SUBSCRIPTION': {
                    // Subscription status sync and feature gating
                    const now = new Date().toISOString();
                    const { data: expiredSubs, error: subError } = await this.client.from('subscriptions').select('id, user_id, family_space_id').lt('expires_at', now).eq('status', 'active');
                    if (!subError && expiredSubs && expiredSubs.length > 0) {
                        const subIds = expiredSubs.map(s => s.id);
                        const spaceIds = expiredSubs.map(s => s.family_space_id).filter(id => id);
                        
                        await this.client.from('subscriptions').update({ status: 'expired' }).in('id', subIds);
                        // Downgrade family spaces to free tier if subscription expired
                        if (spaceIds.length > 0) {
                            await this.client.from('family_spaces').update({ plan_tier: 'free', features_gated: true }).in('id', spaceIds);
                        }
                    }
                    break;
                }

                case 'JOB-ABUSE': {
                    // Abuse report aggregation and escalation
                    const { data: reports, error: reportError } = await this.client.from('abuse_reports').select('reported_user_id').eq('status', 'pending');
                    if (!reportError && reports && reports.length > 0) {
                        const counts = {};
                        reports.forEach(r => {
                            if (r.reported_user_id) counts[r.reported_user_id] = (counts[r.reported_user_id] || 0) + 1;
                        });
                        
                        // Escalate if reported 3 or more times
                        for (const [userId, count] of Object.entries(counts)) {
                            if (count >= 3) {
                                await this.client.from('users').update({ status: 'suspended', suspended_reason: 'Multiple abuse reports pending review' }).eq('id', userId);
                            }
                        }
                        
                        await this.client.from('abuse_reports').update({ status: 'processed' }).eq('status', 'pending');
                    }
                    break;
                }

                case 'JOB-STORY-EXPIRY': {
                    // Expiring 24-hour stories
                    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
                    const { data: oldStories, error: storyError } = await this.client.from('stories').select('id').lt('created_at', twentyFourHoursAgo).eq('status', 'active');
                    if (!storyError && oldStories && oldStories.length > 0) {
                        const ids = oldStories.map(s => s.id);
                        await this.client.from('stories').update({ status: 'expired' }).in('id', ids);
                    }
                    break;
                }

                case 'JOB-WEBHOOK-RETRY':
                case 'JOB-DEADLETTER-RECOVERY':
                default:
                    throw new Error('Scheduled handler is not implemented for ' + job.id);
            }
            
            const durationMs = Date.now() - startTime;
            
            // Mark Success
            await this.client.from('background_jobs').update({
                status: 'success',
                last_run_duration: `${durationMs}ms`,
                success_count: (job.success_count || 0) + 1,
                failure_reason: null
            }).eq('id', job.id);
            
        } catch (err) {
            const durationMs = Date.now() - startTime;
            
            // Mark Failure
            await this.client.from('background_jobs').update({
                status: 'failed',
                last_run_duration: `${durationMs}ms`,
                failure_reason: err.message,
                retry_count: (job.retry_count || 0) + 1
            }).eq('id', job.id);
        } finally {
            this.activeJobsCount--;
            // Clear worker's current job state if completely idle
            if (this.activeJobsCount === 0) {
                await this.client.from('system_workers').update({ current_job_id: null }).eq('id', this.workerId);
            }
        }
    }
}

export default new JobsEngine();
