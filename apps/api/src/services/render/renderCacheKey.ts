import crypto from 'crypto';

export interface RenderCacheKeyInput {
  urlToHash: string;
  clipStart: number;
  clipEnd: number;
  cropPlan?: unknown;
  aspectRatio?: string;
  framingMode?: string;
  captionStyle?: string;
  captionWords?: unknown;
  generationMode?: string;
  hookText?: string;
  censorProfanity?: boolean;
  enableMicroSfx?: boolean;
}

export function computeRenderCacheKey(input: RenderCacheKeyInput): string {
  const payload = JSON.stringify({
    url: input.urlToHash || '',
    clipStart: input.clipStart ?? 0,
    clipEnd: input.clipEnd ?? 0,
    cropPlan: input.cropPlan || {},
    aspectRatio: input.aspectRatio || '',
    framingMode: input.framingMode || '',
    captionStyle: input.captionStyle || '',
    captionWords: input.captionWords || [],
    generationMode: input.generationMode || '',
    hookText: input.hookText || '',
    ...(input.censorProfanity ? { censorProfanity: true } : {}),
    ...(input.enableMicroSfx ? { enableMicroSfx: true } : {}),
  });
  return crypto.createHash('md5').update(payload).digest('hex');
}
