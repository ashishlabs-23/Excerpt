import { FormatProfileId } from '../contracts/RenderPlan';

export interface BrandPreset {
  id: string;
  name: string;
  fontName: string;
  primaryColorHex: string;
  highlightColorHex: string;
  captionPreset: 'submagic' | 'hormozi' | 'tiktok' | 'minimal';
  defaultFormatProfile: FormatProfileId;
  audioNormalizationLufs: number;
  logoSafeZone?: {
    corner: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
    marginPx: number;
  };
  ctaOverlayText?: string;
}

export const DEFAULT_BRAND_PRESET: BrandPreset = {
  id: 'default',
  name: 'Excerpt Standard',
  fontName: 'Montserrat',
  primaryColorHex: '#FFFFFF',
  highlightColorHex: '#EC4899',
  captionPreset: 'submagic',
  defaultFormatProfile: '1080-1920',
  audioNormalizationLufs: -14,
};

export function resolveBrandPreset(partial?: Partial<BrandPreset> | null): BrandPreset {
  if (!partial) return DEFAULT_BRAND_PRESET;
  return {
    ...DEFAULT_BRAND_PRESET,
    ...partial,
    audioNormalizationLufs:
      typeof partial.audioNormalizationLufs === 'number' && Number.isFinite(partial.audioNormalizationLufs)
        ? Math.max(-24, Math.min(-6, partial.audioNormalizationLufs))
        : DEFAULT_BRAND_PRESET.audioNormalizationLufs,
  };
}
