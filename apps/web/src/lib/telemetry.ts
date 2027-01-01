// Lightweight client-side telemetry — no external SDK required.
// Batches events and flushes to /api/telemetry; falls back to console.debug in dev.
import { apiUrl } from './api';

export type TelemetryEvent =
  | { type: 'page_view'; path: string; referrer?: string }
  | { type: 'clip_export_start'; clipId: string; aspectRatio: '1080-1920' | '1920-1080' }
  | { type: 'clip_export_complete'; clipId: string; durationMs: number }
  | { type: 'api_error'; endpoint: string; statusCode: number; message: string }
  | { type: 'upload_start'; fileType: string; fileSizeMb: number }
  | { type: 'feature_flag_impression'; flag: string; value: string | boolean }
  | { type: 'web_vital'; name: 'LCP' | 'FID' | 'CLS' | 'TTFB' | 'FCP'; value: number };

const FLUSH_INTERVAL_MS = 10_000;
const MAX_QUEUE_SIZE = 50;

const isDev = typeof process !== 'undefined' && process.env.NODE_ENV === 'development';

class TelemetryClient {
  private queue: TelemetryEvent[] = [];
  private flushInterval: ReturnType<typeof setInterval> | null = null;
  private isDev = isDev;

  constructor() {
    // Only start the interval in browser contexts
    if (typeof window !== 'undefined') {
      this.flushInterval = setInterval(() => {
        void this.flush();
      }, FLUSH_INTERVAL_MS);

      // Flush remaining events before the page unloads
      window.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
          void this.flush();
        }
      });
    }
  }

  track(event: TelemetryEvent): void {
    this.queue.push(event);

    if (this.isDev) {
      console.debug('[telemetry]', event);
    }

    // Eagerly flush when the queue grows too large
    if (this.queue.length >= MAX_QUEUE_SIZE) {
      void this.flush();
    }
  }

  trackWebVitals(): void {
    if (typeof window === 'undefined') return;

    // Use standard PerformanceObserver if available
    try {
      if ('PerformanceObserver' in window) {
        const po = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.entryType === 'largest-contentful-paint') {
              this.track({ type: 'web_vital', name: 'LCP', value: Math.round(entry.startTime) });
            }
          }
        });
        po.observe({ type: 'largest-contentful-paint', buffered: true });
      }
    } catch {
      // Silently skip if performance observer type is unsupported
    }
  }

  async flush(): Promise<void> {
    if (this.queue.length === 0) return;

    const batch = this.queue.splice(0, this.queue.length);

    if (this.isDev) {
      console.debug(`[telemetry] flushing ${batch.length} event(s)`);
      return;
    }

    try {
      const res = await fetch(apiUrl('/api/telemetry'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ events: batch }),
        // keepalive ensures the request completes even if the page unloads
        keepalive: true,
      });
      if (!res.ok) {
        // Drop batch on non-2xx (e.g. 404/401) so memory never grows unboundedly
        return;
      }
    } catch {
      // Best-effort telemetry: drop failed batches instead of re-queueing forever
    }
  }

  destroy(): void {
    if (this.flushInterval !== null) {
      clearInterval(this.flushInterval);
      this.flushInterval = null;
    }
  }
}

export const telemetry = new TelemetryClient();
