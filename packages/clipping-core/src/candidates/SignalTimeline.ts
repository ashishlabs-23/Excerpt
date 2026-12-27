/**
 * SignalTimeline.ts
 *
 * Pure, zero-I/O 1-second binned multimodal signal timeline (Clips Kitty / REZE pattern).
 * Normalizes audio energy, scene cuts, motion, and optional audience heatmap per video
 * so quiet podcasts and loud streams both surface clear peak windows for LLM & deterministic scoring.
 */

export interface OneSecondSignalInput {
  durationSec: number;
  audioEnergy?: Array<{ second: number; energy: number }>;
  sceneCutsSec?: number[];
  motion?: Array<{ second: number; score: number }>;
  heatmap?: Array<{ startSec: number; endSec: number; value: number }>;
}

export interface SignalBin {
  second: number;
  audio: number;       // normalized [0, 1]
  sceneCut: number;    // 0 or 1+ normalized [0, 1]
  motion: number;      // normalized [0, 1]
  heatmap: number;     // normalized [0, 1]
  payoffJump: boolean; // quiet bin immediately followed by high audio spike
  composite: number;   // fused saliency [0, 1]
}

export interface SignalTimelineResult {
  bins: SignalBin[];
  peakSeconds: number[];
  summaryText: string;
}

function normalizeArray(values: number[]): number[] {
  let max = 0;
  for (const v of values) {
    if (Number.isFinite(v) && v > max) max = v;
  }
  if (max <= 0) return values.map(() => 0);
  return values.map(v => (Number.isFinite(v) && v > 0 ? Number((v / max).toFixed(3)) : 0));
}

export function buildOneSecondSignalTimeline(input: OneSecondSignalInput): SignalTimelineResult {
  const totalSec = Math.max(0, Math.ceil(Number(input.durationSec) || 0));
  if (totalSec === 0) {
    return { bins: [], peakSeconds: [], summaryText: '' };
  }

  const rawAudio = new Array<number>(totalSec).fill(0);
  const rawCuts = new Array<number>(totalSec).fill(0);
  const rawMotion = new Array<number>(totalSec).fill(0);
  const rawHeatmap = new Array<number>(totalSec).fill(0);

  for (const pt of input.audioEnergy || []) {
    const idx = Math.floor(pt.second);
    if (idx >= 0 && idx < totalSec && Number.isFinite(pt.energy)) {
      rawAudio[idx] = Math.max(rawAudio[idx], Math.max(0, pt.energy));
    }
  }
  for (const cutSec of input.sceneCutsSec || []) {
    const idx = Math.floor(cutSec);
    if (idx >= 0 && idx < totalSec) {
      rawCuts[idx] += 1;
    }
  }
  for (const pt of input.motion || []) {
    const idx = Math.floor(pt.second);
    if (idx >= 0 && idx < totalSec && Number.isFinite(pt.score)) {
      rawMotion[idx] = Math.max(rawMotion[idx], Math.max(0, pt.score));
    }
  }
  for (const seg of input.heatmap || []) {
    if (!Number.isFinite(seg.value) || seg.value <= 0) continue;
    const s = Math.max(0, Math.floor(seg.startSec));
    const e = Math.min(totalSec - 1, Math.floor(seg.endSec));
    for (let idx = s; idx <= e; idx++) {
      rawHeatmap[idx] = Math.max(rawHeatmap[idx], seg.value);
    }
  }

  const audio = normalizeArray(rawAudio);
  const cuts = normalizeArray(rawCuts);
  const motion = normalizeArray(rawMotion);
  const heatmap = normalizeArray(rawHeatmap);

  const hasAudio = audio.some(v => v > 0);
  const hasCuts = cuts.some(v => v > 0);
  const hasMotion = motion.some(v => v > 0);
  const hasHeatmap = heatmap.some(v => v > 0);

  const bins: SignalBin[] = [];
  for (let s = 0; s < totalSec; s++) {
    const prevAudio = s > 0 ? audio[s - 1] : 0;
    const payoffJump = hasAudio && prevAudio <= 0.3 && audio[s] >= 0.75;

    let wSum = 0;
    let wTot = 0;
    if (hasAudio) { wSum += audio[s] * 0.45; wTot += 0.45; }
    if (hasCuts) { wSum += cuts[s] * 0.15; wTot += 0.15; }
    if (hasMotion) { wSum += motion[s] * 0.2; wTot += 0.2; }
    if (hasHeatmap) { wSum += heatmap[s] * 0.2; wTot += 0.2; }
    const baseComposite = wTot > 0 ? wSum / wTot : 0;
    const composite = Number(Math.min(1, baseComposite + (payoffJump ? 0.12 : 0)).toFixed(3));

    bins.push({
      second: s,
      audio: audio[s],
      sceneCut: cuts[s],
      motion: motion[s],
      heatmap: heatmap[s],
      payoffJump,
      composite,
    });
  }

  const peakSeconds = [...bins]
    .filter(b => b.composite >= 0.65)
    .sort((a, b) => b.composite - a.composite)
    .slice(0, 12)
    .sort((a, b) => a.second - b.second)
    .map(b => b.second);

  const summaryLines = peakSeconds.map(sec => {
    const b = bins[sec];
    const tags: string[] = [];
    if (b.audio >= 0.7) tags.push(`audio=${b.audio.toFixed(2)}`);
    if (b.payoffJump) tags.push('silence_to_spike');
    if (b.sceneCut > 0) tags.push('scene_cut');
    if (b.motion >= 0.6) tags.push(`motion=${b.motion.toFixed(2)}`);
    if (b.heatmap >= 0.6) tags.push(`replayed=${b.heatmap.toFixed(2)}`);
    return `${sec}s [${tags.join(', ') || `score=${b.composite.toFixed(2)}`}]`;
  });

  const summaryText = summaryLines.length > 0
    ? `MULTIMODAL SIGNAL PEAKS (per-video normalized):\n${summaryLines.join('\n')}`
    : '';

  return { bins, peakSeconds, summaryText };
}
