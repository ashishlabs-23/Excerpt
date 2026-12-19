/**
 * telemetry.ts — Internal API Telemetry Ingestion Endpoint.
 *
 * Receives client-side performance events from the Next.js frontend and
 * logs them as structured JSON for aggregation by any observability backend.
 *
 * POST /api/telemetry
 * GET  /api/telemetry/circuit-breakers  (admin: circuit breaker metrics)
 */

import { Router, Request, Response } from 'express';
import { circuitBreakerRegistry } from '../infrastructure/CircuitBreaker';
import { requireUserJWT } from '../middleware/auth';
import { adminAuth } from '../middleware/adminAuth';

const router: Router = Router();

// ─── Allowed telemetry event types ───────────────────────────────────────────
const ALLOWED_TYPES = new Set([
  'page_view',
  'clip_export_start',
  'clip_export_complete',
  'api_error',
  'upload_start',
  'feature_flag_impression',
  'web_vital',
]);

interface TelemetryPayload {
  events: Array<{
    type: string;
    [key: string]: unknown;
  }>;
  sessionId?: string;
  userAgent?: string;
  timestamp?: number;
}

/**
 * POST /api/telemetry
 * Accepts batched client-side telemetry events.
 */
router.post('/', requireUserJWT, (req: Request, res: Response) => {
  try {
    const rawSize = Buffer.byteLength(JSON.stringify(req.body || {}), 'utf8');
    if (rawSize > 16 * 1024) {
      return res.status(413).json({ error: 'Telemetry payload exceeds 16KB limit' });
    }
    const body = req.body as TelemetryPayload;

    if (!body || !Array.isArray(body.events) || body.events.length > 50) {
      return res.status(400).json({ error: 'Invalid events array (max 50 events)' });
    }

    const events = body.events
      .filter(e => e && typeof e.type === 'string' && ALLOWED_TYPES.has(e.type))
      .map(e => ({
        type: e.type,
        name: typeof e.name === 'string' ? e.name.slice(0, 80) : undefined,
        value: typeof e.value === 'number' && Number.isFinite(e.value) ? e.value : undefined,
        path: typeof e.path === 'string' ? e.path.slice(0, 160) : undefined,
      }));

    if (events.length === 0) {
      return res.status(204).send();
    }

    // Structured log each event — picked up by any log aggregator
    for (const event of events) {
      console.log(
        JSON.stringify({
          level: 'info',
          source: 'client_telemetry',
          sessionId: body.sessionId,
          userAgent: body.userAgent,
          clientTimestamp: body.timestamp,
          ...event,
        })
      );
    }

    return res.status(204).send();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    console.error(`[Telemetry]: Ingestion error: ${msg}`);
    return res.status(500).json({ error: 'Internal error' });
  }
});

/**
 * GET /api/telemetry/circuit-breakers
 * Returns current state of all registered circuit breakers (admin use).
 */
router.get('/circuit-breakers', adminAuth, (_req: Request, res: Response) => {
  const metrics = circuitBreakerRegistry.getAllMetrics();
  return res.json({
    timestamp: new Date().toISOString(),
    circuitBreakers: metrics,
  });
});

/**
 * POST /api/telemetry/circuit-breakers/:name/reset
 * Force-resets a named circuit breaker (admin / on-call use only).
 */
router.post('/circuit-breakers/:name/reset', adminAuth, (req: Request, res: Response) => {
  const name = String(req.params.name);
  try {
    circuitBreakerRegistry.reset(name);
    return res.json({ success: true, message: `Circuit '${name}' reset to CLOSED.` });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    return res.status(400).json({ error: msg });
  }
});

export default router;
