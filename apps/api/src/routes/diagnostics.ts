import { Router, Request, Response } from 'express';
import { DatabaseService } from '../services/supabaseService';
import { adminAuth } from '../middleware/adminAuth';
import { workerRegistry } from '../index';

const router: Router = Router();
const db = new DatabaseService();

router.use(adminAuth);

router.get('/jobs', async (req: Request, res: Response) => {
  try {
    const { data, error } = await db.getSupabase()
      .from('jobs')
      .select('id, user_id, youtube_url, status, progress, created_at, updated_at, failed_reason, debug_data, performance_metrics, worker_id')
      .order('created_at', { ascending: false })
      .limit(100);

    if (error) throw error;
    res.json({ jobs: data });
  } catch (err: any) {
    const msg = process.env.NODE_ENV === 'production' ? 'Internal server error' : (err?.message || 'Internal server error');
    res.status(500).json({ error: msg });
  }
});

router.get('/workers', async (req: Request, res: Response) => {
  const now = Date.now();
  const workers = workerRegistry.map((w) => ({
    name: w.label,
    pid: w.pid,
    status: w.running ? 'Running' : w.stopped ? 'Stopped' : 'Down',
    running: w.running,
    stopped: w.stopped,
    restarts: w.restartCount,
    uptime: w.startedAt && w.running ? Math.floor((now - w.startedAt) / 1000) : 0,
  }));
  res.json({ workers });
});

export default router;
