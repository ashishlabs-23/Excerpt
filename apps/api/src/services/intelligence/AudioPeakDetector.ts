/**
 * AudioPeakDetector - Detects energetic audio moments (cheers, laughs, screams, volume spikes)
 * Inspired by PeakCut (https://github.com/haziqahmedqasmi/PeakCut) loudness-based highlight detection.
 *
 * Runs locally, deterministic, fast (<10ms).
 */

export interface AudioEnergyPoint {
  second?: number;
  timestamp?: number;
  energy: number; // 0.0 to 1.0 (or normalized RMS)
}

export interface AudioPeakCandidate {
  startSec: number;
  endSec: number;
  peakSec: number;
  score: number; // 0 - 100
  energyProminence: number;
  label: string;
}

export interface AudioPeakOptions {
  targetDurationSec?: number;
  minDurationSec?: number;
  maxDurationSec?: number;
  energyThreshold?: number; // default: 0.60
  prePeakLeadSec?: number;  // lead-in context before peak (default: 4.0s)
  adaptiveLeadIn?: boolean; // when true, snap start to preceding energy valley instead of fixed lead-in
  speechOnsetsSec?: number[]; // optional speech onset timestamps for cleaner lead-in snapping
}

export class AudioPeakDetector {
  /**
   * Detects highlight candidate segments anchored around volume and energy peaks.
   */
  public detectPeaks(
    timeline: AudioEnergyPoint[],
    totalDurationSec: number,
    options: AudioPeakOptions = {}
  ): AudioPeakCandidate[] {
    if (!timeline || timeline.length === 0 || totalDurationSec <= 0) {
      return [];
    }

    const minDur = Math.max(5, options.minDurationSec ?? 15);
    const maxDur = Math.min(totalDurationSec, options.maxDurationSec ?? 60);
    const targetDur = Math.min(maxDur, Math.max(minDur, options.targetDurationSec ?? 30));
    const leadSec = options.prePeakLeadSec ?? 4.0;
    const threshold = options.energyThreshold ?? 0.60;

    // Normalize timeline items so either 'second' or 'timestamp' is supported,
    // drop non-finite points, and sort ascending by timestamp before crest detection.
    const normalized = timeline
      .map((p, idx) => ({
        second: Number(p.second ?? p.timestamp ?? idx),
        energy: Number(p.energy ?? 0),
      }))
      .filter(p => Number.isFinite(p.second) && Number.isFinite(p.energy))
      .sort((a, b) => a.second - b.second);

    if (normalized.length === 0) {
      return [];
    }

    // 1. Robust statistics: Median + MAD (Median Absolute Deviation) z-score
    // Resistant to extreme outliers (screams, clapping, clipping) that skew mean/stdDev.
    const energies = normalized.map(p => p.energy);
    const computeMedian = (values: number[]): number => {
      if (values.length === 0) return 0;
      const sorted = [...values].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
    };

    const median = computeMedian(energies);
    const absDevs = energies.map(e => Math.abs(e - median));
    const mad = computeMedian(absDevs);
    const mean = energies.reduce((a, b) => a + b, 0) / energies.length;
    const variance = energies.reduce((sum, val) => sum + Math.pow(val - mean, 2), 0) / energies.length;
    const stdDev = Math.sqrt(variance);

    // Consistency factor 1.4826 converts MAD to an unbiased sigma estimator for Gaussian data.
    // Fall back to stdDev when MAD is 0 (e.g., flat baseline with a few sparse spikes).
    const robustSigma = mad > 0 ? 1.4826 * mad : stdDev;

    // Dynamic peak cutoff: either absolute threshold or median + 1.25 * robustSigma
    const peakCutoff = Math.max(threshold, median + 1.25 * robustSigma);

    // 2. Identify local maxima above the cutoff
    const rawPeaks: { second: number; energy: number; prominence: number }[] = [];
    for (let i = 0; i < normalized.length; i++) {
      const curr = normalized[i];
      if (curr.energy >= peakCutoff) {
        const prev = i > 0 ? normalized[i - 1].energy : 0;
        const next = i < normalized.length - 1 ? normalized[i + 1].energy : 0;
        // Check if local crest
        if (curr.energy >= prev && curr.energy >= next) {
          const prominence = curr.energy - median;
          rawPeaks.push({ second: curr.second, energy: curr.energy, prominence });
        }
      }
    }

    if (rawPeaks.length === 0) {
      // Fallback: If no sharp peak exceeded cutoff, take highest energy window
      const sortedByEnergy = [...normalized].sort((a, b) => b.energy - a.energy);
      if (sortedByEnergy.length > 0) {
        const top = sortedByEnergy[0];
        rawPeaks.push({ second: top.second, energy: top.energy, prominence: top.energy - median });
      }
    }

    // 3. Cluster peaks and expand into valid candidate clip time windows
    const candidates: AudioPeakCandidate[] = [];
    // Sort peaks descending by prominence
    rawPeaks.sort((a, b) => b.prominence - a.prominence);

    const resolveStartSec = (peakSec: number): number => {
      const defaultStart = Math.max(0, peakSec - leadSec);
      const searchFloor = Math.max(0, peakSec - Math.max(leadSec * 2, 6.0));
      const searchCeil = Math.max(searchFloor, peakSec - 0.5);

      if (options.speechOnsetsSec && options.speechOnsetsSec.length > 0) {
        const eligibleOnsets = options.speechOnsetsSec.filter(
          t => t >= searchFloor && t <= searchCeil
        );
        if (eligibleOnsets.length > 0) {
          return eligibleOnsets.reduce((best, curr) =>
            Math.abs(curr - defaultStart) < Math.abs(best - defaultStart) ? curr : best
          );
        }
      }

      if (options.adaptiveLeadIn) {
        const valleyFloor = median + 0.25 * robustSigma;
        let bestValley: { second: number; energy: number } | null = null;
        for (const p of normalized) {
          if (p.second >= searchFloor && p.second <= searchCeil) {
            if (!bestValley || p.energy < bestValley.energy) {
              bestValley = p;
            }
          }
        }
        if (bestValley && bestValley.energy <= valleyFloor) {
          return Math.max(0, bestValley.second);
        }
      }

      return defaultStart;
    };

    for (const peak of rawPeaks) {
      // Adaptive speech-onset/valley lead-in when requested, else fixed leadSec
      let start = resolveStartSec(peak.second);
      let end = Math.min(totalDurationSec, start + targetDur);

      // Adjust if clamped at end
      if (end - start < minDur) {
        start = Math.max(0, end - minDur);
      }

      // Check if overlapping substantially with an already selected peak
      const isOverlap = candidates.some(existing => {
        const overlapStart = Math.max(existing.startSec, start);
        const overlapEnd = Math.min(existing.endSec, end);
        return Math.max(0, overlapEnd - overlapStart) > targetDur * 0.5;
      });

      if (!isOverlap) {
        const scale = robustSigma || stdDev || 0.1;
        const normalizedScore = Math.min(100, Math.max(40, Math.round(50 + (peak.prominence / scale) * 18)));
        candidates.push({
          startSec: Number(start.toFixed(2)),
          endSec: Number(end.toFixed(2)),
          peakSec: Number(peak.second.toFixed(2)),
          score: normalizedScore,
          energyProminence: Number(peak.prominence.toFixed(3)),
          label: `Audio Peak (${Number(peak.second.toFixed(1))}s, ${Math.round(peak.energy * 100)}% energy)`,
        });
      }

      if (candidates.length >= 8) break;
    }

    return candidates.sort((a, b) => b.score - a.score);
  }
}

export const audioPeakDetector = new AudioPeakDetector();
