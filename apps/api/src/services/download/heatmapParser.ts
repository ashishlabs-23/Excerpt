/**
 * Pure parser for YouTube "most-replayed" heatmap arrays returned in yt-dlp info JSON.
 * Format: [{ start_time: number, end_time: number, value: number }]
 * Zero extra API calls, zero I/O.
 */

export interface HeatmapSegment {
  startSec: number;
  endSec: number;
  value: number; // normalized [0, 1]
}

export function parseYtDlpHeatmap(rawHeatmap: unknown): HeatmapSegment[] {
  if (!Array.isArray(rawHeatmap) || rawHeatmap.length === 0) return [];

  const parsed: HeatmapSegment[] = [];
  let maxVal = 0;

  for (const item of rawHeatmap) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const startSec = Number(obj.start_time ?? obj.startSec);
    const endSec = Number(obj.end_time ?? obj.endSec);
    const value = Number(obj.value);
    if (
      !Number.isFinite(startSec) ||
      !Number.isFinite(endSec) ||
      !Number.isFinite(value) ||
      endSec <= startSec ||
      value < 0
    ) {
      continue;
    }
    if (value > maxVal) maxVal = value;
    parsed.push({ startSec: Math.max(0, startSec), endSec, value });
  }

  if (parsed.length === 0 || maxVal <= 0) return [];
  return parsed
    .map(seg => ({
      startSec: seg.startSec,
      endSec: seg.endSec,
      value: Number((seg.value / maxVal).toFixed(4)),
    }))
    .sort((a, b) => a.startSec - b.startSec);
}

/**
 * Computes the peak normalized heatmap score overlapping [clipStartSec, clipEndSec].
 * Returns undefined if no heatmap data overlaps the clip (so ranking never penalizes absent data).
 */
export function extractCandidateHeatmapScore(
  heatmap: HeatmapSegment[],
  clipStartSec: number,
  clipEndSec: number
): number | undefined {
  if (!Array.isArray(heatmap) || heatmap.length === 0 || clipEndSec <= clipStartSec) {
    return undefined;
  }

  let peak = -1;
  for (const seg of heatmap) {
    if (seg.endSec > clipStartSec && seg.startSec < clipEndSec) {
      if (seg.value > peak) peak = seg.value;
    }
  }
  return peak >= 0 ? peak : undefined;
}
