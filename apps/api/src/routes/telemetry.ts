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
router.post('/', (req: Request, res: Response) => {
  try {
    const body = req.body as TelemetryPayload;

    if (!body || !Array.isArray(body.events)) {
      return res.status(400).json({ error: 'Missing events array' });
    }

    const events = body.events.filter(e => ALLOWED_TYPES.has(e.type));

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
router.get('/circuit-breakers', (_req: Request, res: Response) => {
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
router.post('/circuit-breakers/:name/reset', (req: Request, res: Response) => {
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
