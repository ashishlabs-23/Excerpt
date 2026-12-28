import fs from 'fs';
import path from 'path';

export interface StockBRollResult {
  videoPath: string;
  query: string;
  durationSec: number;
  sourceUrl: string;
}

/**
 * Opt-in free Pexels vertical HD stock B-roll fetcher.
 * Zero new dependencies, zero GPU. Dormant unless PEXELS_API_KEY is set.
 */
export async function fetchPexelsVerticalClip(
  query: string,
  outPath: string,
  timeoutMs = 8000
): Promise<StockBRollResult | null> {
  const apiKey = process.env.PEXELS_API_KEY?.trim();
  const cleanQuery = (query || '').trim();
  if (!apiKey || !cleanQuery) return null;

  try {
    const searchUrl =
      `https://api.pexels.com/videos/search?query=${encodeURIComponent(cleanQuery)}` +
      `&orientation=portrait&per_page=3&size=medium`;
    const resp = await fetch(searchUrl, {
      headers: { Authorization: apiKey },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) return null;

    const data = (await resp.json()) as {
      videos?: Array<{
        duration?: number;
        video_files?: Array<{ link?: string; width?: number; height?: number; file_type?: string }>;
      }>;
    };
    const videos = Array.isArray(data.videos) ? data.videos : [];
    for (const v of videos) {
      const files = Array.isArray(v.video_files) ? v.video_files : [];
      const portraitMp4 = files.find(
        (f) =>
          f.file_type === 'video/mp4' &&
          typeof f.link === 'string' &&
          f.link.startsWith('https://') &&
          (f.height ?? 0) >= (f.width ?? 0)
      );
      if (!portraitMp4?.link) continue;

      const mediaResp = await fetch(portraitMp4.link, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!mediaResp.ok) continue;

      const buf = Buffer.from(await mediaResp.arrayBuffer());
      if (buf.length === 0) continue;

      const dir = path.dirname(outPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(outPath, buf);

      return {
        videoPath: outPath,
        query: cleanQuery,
        durationSec: Math.max(1, Number(v.duration) || 5),
        sourceUrl: portraitMp4.link,
      };
    }
    return null;
  } catch {
    return null;
  }
}
