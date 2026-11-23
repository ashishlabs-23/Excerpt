import { DatabaseService } from './supabaseService';
import { StorageIntegrityMonitor } from './StorageIntegrityMonitor';
import { RetentionService } from './RetentionService';
import fs from 'fs';
import path from 'path';

export class ZombieSweeperService {
  private db: DatabaseService;
  private isRunning: boolean = false;
  private intervalId: NodeJS.Timeout | null = null;
  private readonly STALE_THRESHOLD_MINUTES = 30;
  private readonly FAIL_THRESHOLD_MINUTES = 15; // Time after being requeued before failing
  private sweepCount: number = 0;              // tracks how many sweeps have run
  private readonly RETENTION_INTERVAL_SWEEPS = 30; // run retention every 30 sweeps (~30 min)

  constructor() {
    this.db = new DatabaseService();
  }

  public start(intervalMs: number = 60000) {
    if (this.intervalId) return;
    console.log(`[ZombieSweeper]: Started interval sweeps every ${intervalMs}ms`);
    this.intervalId = setInterval(() => this.sweep(), intervalMs);
    // Initial sweep: run quickly after boot (5 seconds)
    setTimeout(() => this.sweep(), 5000);
  }

  public stop() {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
  }

  private async sweep() {
    if (this.isRunning) return;
    this.isRunning = true;
    this.sweepCount++;
    try {
      const supabase = this.db.getSupabase();
      
      // 0. Storage Integrity Sweep
      await StorageIntegrityMonitor.getInstance().sweepDriftedClips();

      // 0b. Retention Sweep — runs on very first sweep after boot, then periodically
      if (this.sweepCount === 1 || this.sweepCount % this.RETENTION_INTERVAL_SWEEPS === 0) {
        try {
          await RetentionService.getInstance().run();
        } catch (retentionErr) {
          console.error(`[ZombieSweeper]: RetentionService error:`, retentionErr);
        }
      }

      // 1. Sweep Jobs (Analysis/Clipping)
      // Transition 1: pending/processing/cancelling -> stale
      const staleJobThreshold = new Date(Date.now() - this.STALE_THRESHOLD_MINUTES * 60000).toISOString();
      const { data: staleJobs, error: staleJobErr } = await supabase
        .from('jobs')
        .select('id, status, payload')
        .in('status', ['pending', 'processing', 'detecting_clips', 'transcribing', 'cancelling'])
        .lt('updated_at', staleJobThreshold);

      if (staleJobs && staleJobs.length > 0) {
        console.warn(`[ZombieSweeper]: Found ${staleJobs.length} active jobs without heartbeat for ${this.STALE_THRESHOLD_MINUTES}m. Marking as stale.`);
        for (const job of staleJobs) {
          await supabase.from('jobs').update({ status: 'stale', updated_at: new Date().toISOString() }).eq('id', job.id);
        }
      }

      // Transition 2: stale -> queued
      const requeueThreshold = new Date(Date.now() - this.FAIL_THRESHOLD_MINUTES * 60000).toISOString();
      const { data: toRequeueJobs } = await supabase
        .from('jobs')
        .select('id, status, payload')
        .eq('status', 'stale')
        .lt('updated_at', requeueThreshold);
        
      if (toRequeueJobs && toRequeueJobs.length > 0) {
        console.warn(`[ZombieSweeper]: Requeuing ${toRequeueJobs.length} stale jobs back to queued.`);
        for (const job of toRequeueJobs) {
          await supabase.from('jobs').update({ status: 'queued', locked_by: null, worker_id: null, updated_at: new Date().toISOString() }).eq('id', job.id);
        }
      }

      // Transition 3: stale jobs that never recovered -> failed
      const { data: toFailJobs } = await supabase
        .from('jobs')
        .select('id')
        .eq('status', 'stale')
        .lt('updated_at', requeueThreshold);
        
      if (toFailJobs && toFailJobs.length > 0) {
        console.warn(`[ZombieSweeper]: Failing ${toFailJobs.length} perpetually stalled jobs.`);
        for (const job of toFailJobs) {
          await supabase.from('jobs').update({ 
            status: 'failed', 
            failed_reason: 'Timeout: Zombie Clip Detection (Heartbeat died multiple times)',
            updated_at: new Date().toISOString() 
          }).eq('id', job.id);
        }
      }

      // 2. Sweep Render Jobs (Video Generation)
      const staleRenders = (await supabase
        .from('render_jobs')
        .select('id, status, attempt_count')
        .in('status', ['pending', 'processing', 'claimed', 'rendering', 'uploading', 'retrying'])
        .lt('updated_at', staleJobThreshold)).data;

      if (staleRenders && staleRenders.length > 0) {
        console.warn(`[ZombieSweeper]: Found ${staleRenders.length} stale render_jobs. Transitioning to stale.`);
        for (const rjob of staleRenders) {
          await supabase.from('render_jobs').update({ status: 'stale', updated_at: new Date().toISOString() }).eq('id', rjob.id);
        }
      }

      const { data: toRequeueRenders } = await supabase
        .from('render_jobs')
        .select('id, attempt_count')
        .eq('status', 'stale')
        .lt('updated_at', requeueThreshold);
        
      if (toRequeueRenders && toRequeueRenders.length > 0) {
        console.warn(`[ZombieSweeper]: Requeuing ${toRequeueRenders.length} stale render_jobs.`);
        for (const rjob of toRequeueRenders) {
          await supabase.from('render_jobs').update({
            status: 'pending',
            locked_by: null,
            attempt_count: Number(rjob.attempt_count || 0) + 1,
            updated_at: new Date().toISOString()
          }).eq('id', rjob.id);
        }
      }

      const { data: toFailRenders } = await supabase
        .from('render_jobs')
        .select('id, clip_id')
        .eq('status', 'stale')
        .lt('updated_at', requeueThreshold);
        
      if (toFailRenders && toFailRenders.length > 0) {
        console.warn(`[ZombieSweeper]: Failing ${toFailRenders.length} perpetually stalled render_jobs.`);
        for (const rjob of toFailRenders) {
          await supabase.from('render_jobs').update({ 
            status: 'failed', 
            last_error: 'Timeout: Zombie Clip Detection',
            updated_at: new Date().toISOString() 
          }).eq('id', rjob.id);
          
          if (rjob.clip_id) {
            await supabase.from('clips').update({ status: 'failed' }).eq('id', rjob.clip_id);
          }
        }
      }

      // 3. Sweep Orphan Clips (Status = pending, but created_at is extremely old)
      const orphanThreshold = new Date(Date.now() - 60 * 60000).toISOString(); // 1 hour
      const { data: orphanClips } = await supabase
        .from('clips')
        .select('id, status, created_at')
        .eq('status', 'pending')
        .lt('created_at', orphanThreshold);

      if (orphanClips && orphanClips.length > 0) {
        console.warn(`[ZombieSweeper]: Failing ${orphanClips.length} old orphan pending clips.`);
        for (const clip of orphanClips) {
          await supabase.from('clips').update({ status: 'failed' }).eq('id', clip.id);
        }
      }

      // 4. Sweep Voiceover Clips
      const { data: staleVoiceovers } = await supabase
        .from('voiceover_clips')
        .select('id')
        .in('status', ['pending', 'processing'])
        .lt('updated_at', staleJobThreshold);

      if (staleVoiceovers && staleVoiceovers.length > 0) {
        console.warn(`[ZombieSweeper]: Failing ${staleVoiceovers.length} stale voiceover clips.`);
        for (const vo of staleVoiceovers) {
          await supabase.from('voiceover_clips').update({ 
            status: 'failed', 
            error_message: 'Timeout: Voiceover generation stalled',
            updated_at: new Date().toISOString() 
          }).eq('id', vo.id);
        }
      }
      
      // 5. Sweep Orphaned Temp Files
      this.sweepTempDisk();

      // 6. Enforce Local Disk Quota (15 GB ceiling)
      this.sweepLocalDiskQuota();

    } catch (err) {
      console.error(`[ZombieSweeper]: Error sweeping zombies:`, err);
    } finally {
      this.isRunning = false;
    }
  }

  private sweepTempDisk() {
    try {
      const tempDirBase = path.join(process.cwd(), 'temp');
      if (!fs.existsSync(tempDirBase)) return;

      const tempFiles = fs.readdirSync(tempDirBase);
      let deletedCount = 0;
      const now = Date.now();
      const FILE_STALE_THRESHOLD_MS = 60 * 60 * 1000; // 1 hour

      const protectedNames = new Set([
        'uploads',
        'cache',
        'retention_sweep.lock',
        'active_queue.json',
        'jobs',
        'local_db.json',
        'consensus_active_learning_queue.json',
      ]);

      for (const file of tempFiles) {
        if (protectedNames.has(file)) continue;
        const filePath = path.join(tempDirBase, file);
        try {
          const stats = fs.statSync(filePath);
          const ext = path.extname(file).toLowerCase();
          const isIntermediateMedia = ext === '.ass' || ext === '.wav' || ext === '.part' || file.includes('-part-');
          const effectiveThreshold = isIntermediateMedia ? 30 * 60 * 1000 : FILE_STALE_THRESHOLD_MS;
          if (now - stats.mtimeMs > effectiveThreshold) {
            if (stats.isDirectory()) {
              fs.rmSync(filePath, { recursive: true, force: true });
            } else {
              fs.unlinkSync(filePath);
            }
            deletedCount++;
          }
        } catch (e) {
          console.warn(`[ZombieSweeper]: Failed to clean up temp file ${filePath}:`, e);
        }
      }

      if (deletedCount > 0) {
        console.log(`[ZombieSweeper]: 🧹 Cleaned up ${deletedCount} orphaned files/directories in temp directory.`);
      }
    } catch (e) {
      console.warn(`[ZombieSweeper]: sweepTempDisk error:`, e);
    }
  }

  public sweepLocalDiskQuota(maxBytes: number = 15 * 1024 * 1024 * 1024) {
    try {
      const tempDirBase = path.join(process.cwd(), 'temp');
      if (!fs.existsSync(tempDirBase)) return;

      const protectedNames = new Set([
        'uploads',
        'cache',
        'retention_sweep.lock',
        'active_queue.json',
        'jobs',
        'local_db.json',
        'consensus_active_learning_queue.json',
      ]);

      interface FileEntry {
        filePath: string;
        size: number;
        mtime: number;
        isDirectory: boolean;
      }

      const files: FileEntry[] = [];
      let totalBytes = 0;

      const getDirSize = (dir: string): number => {
        let size = 0;
        try {
          const entries = fs.readdirSync(dir, { withFileTypes: true });
          for (const entry of entries) {
            const p = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              size += getDirSize(p);
            } else if (entry.isFile()) {
              try {
                size += fs.statSync(p).size;
              } catch (_) {}
            }
          }
        } catch (_) {}
        return size;
      };

      const entries = fs.readdirSync(tempDirBase, { withFileTypes: true });
      for (const entry of entries) {
        if (protectedNames.has(entry.name)) continue;
        const p = path.join(tempDirBase, entry.name);
        try {
          const stats = fs.statSync(p);
          const size = entry.isDirectory() ? getDirSize(p) : stats.size;
          totalBytes += size;
          files.push({
            filePath: p,
            size,
            mtime: stats.mtimeMs,
            isDirectory: entry.isDirectory(),
          });
        } catch (_) {}
      }

      if (totalBytes <= maxBytes) return;

      console.warn(`[ZombieSweeper]: Temp directory size (${(totalBytes / (1024 * 1024 * 1024)).toFixed(2)} GB) exceeds quota (${(maxBytes / (1024 * 1024 * 1024)).toFixed(2)} GB). Evicting oldest files.`);

      // Sort oldest first
      files.sort((a, b) => a.mtime - b.mtime);

      let evictedBytes = 0;
      for (const file of files) {
        if (totalBytes - evictedBytes <= maxBytes) break;
        try {
          if (file.isDirectory) {
            fs.rmSync(file.filePath, { recursive: true, force: true });
          } else {
            fs.unlinkSync(file.filePath);
          }
          evictedBytes += file.size;
        } catch (e) {
          console.warn(`[ZombieSweeper]: Failed to evict ${file.filePath}:`, e);
        }
      }

      console.log(`[ZombieSweeper]: 🧹 Quota enforcement freed ${(evictedBytes / (1024 * 1024)).toFixed(1)} MB.`);
    } catch (e) {
      console.warn(`[ZombieSweeper]: sweepLocalDiskQuota error:`, e);
    }
  }
}
