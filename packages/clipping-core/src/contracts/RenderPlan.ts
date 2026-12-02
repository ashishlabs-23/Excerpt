export type AspectRatio = '1080-1920' | '1920-1080';
export type FormatProfileId = AspectRatio | '1080-1080';
export type RenderFormat = 'mp4';
export type GenerationMode = 'draft' | 'quality';
export type RenderQuality = 'high' | 'draft' | 'quality';

export interface AspectRatioDimensions {
  width: number;
  height: number;
  numericRatio: number;
}

export interface FormatCaptionSafeZone {
  marginBottomPx: number;
  marginTopPx: number;
  maxLines: number;
  fontSize: number;
}

export interface FormatProfile {
  id: FormatProfileId;
  label: string;
  width: number;
  height: number;
  numericRatio: number;
  defaultCropMode: 'smart_crop' | 'widescreen' | 'center_square';
  fallbackCropMode: 'fit_letterbox' | 'widescreen' | 'fit_blur';
  captionSafeZone: FormatCaptionSafeZone;
  optInOnly: boolean;
}

export const FORMAT_PROFILES: Record<FormatProfileId, FormatProfile> = {
  '1080-1920': {
    id: '1080-1920',
    label: 'Vertical Mobile (Shorts / Reels / TikTok)',
    width: 1080,
    height: 1920,
    numericRatio: 1080 / 1920,
    defaultCropMode: 'smart_crop',
    fallbackCropMode: 'fit_letterbox',
    captionSafeZone: {
      marginBottomPx: 380,
      marginTopPx: 180,
      maxLines: 2,
      fontSize: 64,
    },
    optInOnly: false,
  },
  '1920-1080': {
    id: '1920-1080',
    label: 'Landscape Widescreen (YouTube / Desktop)',
    width: 1920,
    height: 1080,
    numericRatio: 1920 / 1080,
    defaultCropMode: 'widescreen',
    fallbackCropMode: 'widescreen',
    captionSafeZone: {
      marginBottomPx: 90,
      marginTopPx: 60,
      maxLines: 2,
      fontSize: 52,
    },
    optInOnly: false,
  },
  '1080-1080': {
    id: '1080-1080',
    label: 'Square Derivative (Opt-In)',
    width: 1080,
    height: 1080,
    numericRatio: 1.0,
    defaultCropMode: 'center_square',
    fallbackCropMode: 'fit_blur',
    captionSafeZone: {
      marginBottomPx: 140,
      marginTopPx: 100,
      maxLines: 2,
      fontSize: 58,
    },
    optInOnly: true,
  },
};

export function getFormatProfile(input?: string | null): FormatProfile {
  if (input === '1080-1080' || input === '1:1') {
    return FORMAT_PROFILES['1080-1080'];
  }
  if (input === '1920-1080' || input === '1920x1080' || input === '16:9') {
    return FORMAT_PROFILES['1920-1080'];
  }
  return FORMAT_PROFILES['1080-1920'];
}

export function getEnabledFormatProfiles(includeOptInSquare = false): FormatProfile[] {
  return Object.values(FORMAT_PROFILES).filter(
    (p) => !p.optInOnly || includeOptInSquare
  );
}

export const ASPECT_RATIO_CONFIGS: Record<AspectRatio, AspectRatioDimensions> = {
  '1080-1920': {
    width: 1080,
    height: 1920,
    numericRatio: 1080 / 1920, // 0.5625
  },
  '1920-1080': {
    width: 1920,
    height: 1080,
    numericRatio: 1920 / 1080, // 1.7777777777777777
  },
};

export function parseAspectRatio(input: string | undefined | null): AspectRatio {
  if (!input) return '1080-1920';
  if (input === '1920-1080' || input === '16:9') return '1920-1080';
  if (input === '1080-1920' || input === '9:16') return '1080-1920';
  return '1080-1920'; // Safe fallback
}

export function isStandardAspectRatio(val: unknown): val is AspectRatio {
  return val === '1080-1920' || val === '1920-1080';
}

export function getAspectRatioDimensions(aspect: AspectRatio): { width: number; height: number } {
  const config = ASPECT_RATIO_CONFIGS[aspect] ?? ASPECT_RATIO_CONFIGS['1080-1920'];
  return { width: config.width, height: config.height };
}

export function getAspectRatioNumeric(aspect: AspectRatio): number {
  const config = ASPECT_RATIO_CONFIGS[aspect] ?? ASPECT_RATIO_CONFIGS['1080-1920'];
  return config.numericRatio;
}

import { CompositionPlan } from '../composition/CompositionPlan';

export interface RenderJobPlan {
  id: string;
  clipId: string;
  aspectRatio: AspectRatio;
  format: RenderFormat;
  quality: RenderQuality;
  generationMode?: GenerationMode;
  composition?: CompositionPlan;
  expectedOutputs: {
    video: boolean;
    thumbnail: boolean;
    subtitle: boolean;
  };
}

export interface DeliveryPolicy {
  allowPartialDelivery: boolean;
  minSuccessfulClips: number;
}

export interface CaptionPolicy {
  required: boolean;
  style?: string;
  allowUncaptionedFallback?: boolean;
}

export interface RenderPlan {
  jobId: string;
  requestedClips: number;
  acceptedCandidates: number;
  renderJobs: RenderJobPlan[];
  expectedArtifacts: number;
  deliveryPolicy: DeliveryPolicy;
  captionPolicy?: CaptionPolicy;
  createdAt: string;
}

export interface PipelineConfig {
  defaultClipCount: number;
  minClipDurationSec: number;
  maxClipDurationSec: number;
}

export const DEFAULT_PIPELINE_CONFIG: PipelineConfig = {
  defaultClipCount: 3,
  minClipDurationSec: 15,
  maxClipDurationSec: 45,
};

export function createRenderPlan(params: {
  jobId: string;
  requestedClips: number;
  acceptedClips: Array<{ id: string; composition?: CompositionPlan }>;
  aspectRatio?: AspectRatio;
  quality?: RenderQuality;
  generationMode?: GenerationMode;
  deliveryPolicy?: Partial<DeliveryPolicy>;
  captionPolicy?: CaptionPolicy;
}): RenderPlan {
  const {
    jobId,
    requestedClips,
    acceptedClips,
    aspectRatio = '1080-1920',
    generationMode,
    quality = generationMode === 'draft' ? 'draft' : 'high',
    deliveryPolicy = {},
    captionPolicy,
  } = params;

  const effectiveGenerationMode: GenerationMode = generationMode || (quality === 'draft' ? 'draft' : 'quality');
  const effectiveCaptionPolicy: CaptionPolicy = captionPolicy || {
    required: true,
    style: 'submagic',
    allowUncaptionedFallback: false,
  };

  const renderJobs: RenderJobPlan[] = acceptedClips.map((clip, index) => ({
    id: `render_job_${jobId}_${clip.id}_${index + 1}`,
    clipId: clip.id,
    aspectRatio,
    format: 'mp4',
    quality,
    generationMode: effectiveGenerationMode,
    composition: clip.composition,
    expectedOutputs: {
      video: true,
      thumbnail: true,
      subtitle: effectiveCaptionPolicy.required,
    },
  }));

  const expectedArtifactsPerJob = 2; // video + thumbnail
  const expectedArtifacts = renderJobs.length * expectedArtifactsPerJob;

  return {
    jobId,
    requestedClips: Math.max(1, requestedClips || DEFAULT_PIPELINE_CONFIG.defaultClipCount),
    acceptedCandidates: acceptedClips.length,
    renderJobs,
    expectedArtifacts,
    deliveryPolicy: {
      allowPartialDelivery: deliveryPolicy.allowPartialDelivery ?? true,
      minSuccessfulClips: deliveryPolicy.minSuccessfulClips ?? Math.min(1, acceptedClips.length),
    },
    captionPolicy: effectiveCaptionPolicy,
    createdAt: new Date().toISOString(),
  };
}
