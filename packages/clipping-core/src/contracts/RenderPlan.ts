export type AspectRatio = '1080-1920' | '1920-1080';
export type RenderFormat = 'mp4';
export type GenerationMode = 'draft' | 'quality';
export type RenderQuality = 'high' | 'draft' | 'quality';

export interface AspectRatioDimensions {
  width: number;
  height: number;
  numericRatio: number;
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
