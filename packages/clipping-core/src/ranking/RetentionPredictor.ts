/**
 * RetentionPredictor.ts
 *
 * Simulates second-by-second audience retention curves R(t) in [0.0, 1.0]
 * for short-form video (TikTok, YouTube Shorts, Instagram Reels).
 *
 * Grounded in empirical algorithmic retention principles:
 * - 3-Second Hook Retention Gate: Viewers make binary stay/swipe decision in t in [0, 3s].
 *   Calculated from speech velocity (WPM), audio loudness attack, and hook keywords.
 * - Pacing & Cadence Decay: Monotone speech without speed variation suffers linear decay.
 * - Saliency Re-engagement Spikes: Speaker changes, camera zooms, or volume spikes restore
 *   viewer dopamine and flatten drop-off curves.
 * - Micro Jump-Cut Dead-Air Penalty: Dead-air pauses > 0.4s cause accelerated decay.
 *
 * Pure deterministic zero-I/O calculation engine.
 */

export interface RetentionWordInput {
  word: string;
  start: number;
  end: number;
}

export interface RetentionPredictorOptions {
  durationSec: number;
  words: RetentionWordInput[];
  initialHookScore?: number;        // 0.0 to 1.0 (default 0.7)
  loudnessAttackDb?: number;         // Loudness at t=0 (e.g. -14 LUFS = strong, -28 LUFS = weak)
  activeSpeakerSwitchTimes?: number[]; // Timestamps of camera/speaker switches
  deadAirGaps?: Array<{ start: number; end: number }>;
}

export interface RetentionCurveResult {
  durationSec: number;
  retentionCurve: Array<{ timeSec: number; retentionPct: number }>; // 0.0 to 100.0
  averageRetentionPct: number;
  hookDropoff3sPct: number;          // Retention at t = 3.0s
  viralityIndex: number;             // Composite 0 to 100 score
  criticalDropoffTimestamps: number[]; // Points where slope is steepest (ideal for B-roll injection)
  pacingMetrics: {
    wordsPerMinute: number;
    wpmVariance: number;
    deadAirDurationSec: number;
  };
}

export class RetentionPredictor {
  public static readonly HOOK_WINDOW_SEC = 3.0;

  /**
   * Computes the simulated second-by-second audience retention profile.
   */
  public static predictRetention(options: RetentionPredictorOptions): RetentionCurveResult {
    const {
      durationSec,
      words,
      initialHookScore = 0.75,
      loudnessAttackDb = -16.0,
      activeSpeakerSwitchTimes = [],
      deadAirGaps = [],
    } = options;

    const dur = Math.max(1, Math.round(durationSec));

    // 1. Calculate Pacing Metrics
    const totalWords = words.length;
    const effectiveSpeechMinutes = dur / 60;
    const wpm = effectiveSpeechMinutes > 0 ? Math.round(totalWords / effectiveSpeechMinutes) : 140;

    // Calculate rolling WPM in 2-second buckets to measure variance
    const bucketCounts: number[] = new Array(Math.ceil(dur / 2)).fill(0);
    for (const w of words) {
      const bucketIdx = Math.min(Math.floor(w.start / 2), bucketCounts.length - 1);
      if (bucketIdx >= 0) bucketCounts[bucketIdx]++;
    }
    const meanCount = bucketCounts.reduce((a, b) => a + b, 0) / Math.max(1, bucketCounts.length);
    const variance = bucketCounts.reduce((acc, c) => acc + Math.pow(c - meanCount, 2), 0) / Math.max(1, bucketCounts.length);

    const totalDeadAir = deadAirGaps.reduce((sum, g) => sum + (g.end - g.start), 0);

    // 2. Initial Hook Retention at t = 3.0s
    // Optimal hook: initialHookScore >= 0.8, loudness > -18 LUFS, WPM >= 150
    const hookFactor = Math.min(1.0, Math.max(0.4, initialHookScore));
    const loudnessFactor = Math.min(1.0, Math.max(0.6, (loudnessAttackDb + 30) / 16));
    const startWpm = words.filter(w => w.start < 3.0 && w.end > 0).length * 20; // 3s scaled to 60s
    const wpmBonus = startWpm >= 140 ? 0.05 : -0.08;

    const r3 = Math.min(0.95, Math.max(0.45, 0.55 + 0.35 * hookFactor * loudnessFactor + wpmBonus));

    // 3. Simulate Second-by-Second Curve
    const curve: Array<{ timeSec: number; retentionPct: number }> = [];
    let currentR = 1.0; // t = 0 starts at 100%

    curve.push({ timeSec: 0, retentionPct: 100.0 });

    const criticalDropoffs: number[] = [];

    // Base decay rate per second after t = 3s (typically ~0.6% to 1.8% per second on TikTok)
    const baseDecay = 0.012 - (variance > 2 ? 0.003 : 0);

    for (let t = 1; t <= dur; t++) {
      let stepDecay: number;

      if (t <= RetentionPredictor.HOOK_WINDOW_SEC) {
        // Fast steep initial drop during the 3-second hook evaluation
        const hookDropPerSec = (1.0 - r3) / RetentionPredictor.HOOK_WINDOW_SEC;
        stepDecay = hookDropPerSec;
      } else {
        // Baseline decay
        stepDecay = baseDecay;

        // Check if inside dead-air pause (penalize drop-off)
        const isDeadAir = deadAirGaps.some(g => t >= g.start && t <= g.end);
        if (isDeadAir) {
          stepDecay *= 2.2;
        }

        // Check if active speaker switch or visual transition re-engages viewer
        const isTransition = activeSpeakerSwitchTimes.some(st => Math.abs(st - t) <= 0.8);
        if (isTransition) {
          stepDecay = 0.0; // Dopamine recovery halts drop-off by plateauing (preserves dR/dt <= 0)
        }
      }

      const prevR = currentR;
      currentR = Math.max(0.12, Math.min(prevR, currentR - stepDecay));

      // Flag steep drop-off points (loss > 4% in 1 second)
      if (prevR - currentR >= 0.035 && t > 2) {
        criticalDropoffs.push(t);
      }

      curve.push({
        timeSec: t,
        retentionPct: Number((currentR * 100).toFixed(1)),
      });
    }

    const avgRetention = curve.reduce((acc, p) => acc + p.retentionPct, 0) / curve.length;
    const hookDropoff3s = curve.find(p => p.timeSec === 3)?.retentionPct ?? Math.round(r3 * 100);

    // Virality Index: 40% 3s hook + 40% avg retention + 20% pacing bonus
    const pacingBonus = Math.min(20, Math.max(0, (wpm >= 140 && wpm <= 200 ? 20 : 10) - totalDeadAir * 2));
    const viralityIndex = Math.min(100, Math.round(hookDropoff3s * 0.40 + avgRetention * 0.40 + pacingBonus));

    return {
      durationSec: dur,
      retentionCurve: curve,
      averageRetentionPct: Number(avgRetention.toFixed(1)),
      hookDropoff3sPct: Number(hookDropoff3s.toFixed(1)),
      viralityIndex,
      criticalDropoffTimestamps: criticalDropoffs,
      pacingMetrics: {
        wordsPerMinute: wpm,
        wpmVariance: Number(variance.toFixed(2)),
        deadAirDurationSec: Number(totalDeadAir.toFixed(2)),
      },
    };
  }
}
