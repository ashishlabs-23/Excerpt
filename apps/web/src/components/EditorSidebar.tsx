'use client';

import React, { useState, useMemo, useCallback, useEffect } from 'react';
import { Switch } from '@/components/ui/switch';
import { Button } from '@/components/ui/button';
import { Slider } from '@/components/ui/slider';
import {
  Wand2, Type, Maximize, Share2, Download, Loader2,
  Sparkles, Crop, Zap, TrendingUp, Clock, LayoutTemplate,
  Sliders, Image, FileCheck, Eye, Smartphone, RotateCcw,
  Layers, ScanFace, Focus, Copy, Check, Flame, Activity, Gauge,
  Volume2, ShieldAlert, BookmarkPlus, Trash2
} from 'lucide-react';
import { RetentionPredictor, RetentionCurveResult } from '@excerpt/clipping-core';
import { authFetch, getClipSocialMetadata, SocialMetadataBundle } from '@/lib/api';

export type FramingMode = 'smart_crop' | 'fit_letterbox' | 'fit_headline' | 'split_stack' | 'ambient_blur' | 'face_focus';

export const RECIPES_STORAGE_KEY = 'excerpt_recipes_v1';

export interface ExportOptions {
  aspectRatio: '1080-1920' | '1920-1080';
  quality: 'high' | 'medium';
  format: 'mp4';
  framingMode?: string;
  cropOffset?: number;
}

export interface EditorRecipe {
  name: string;
  aspectRatio: ExportOptions['aspectRatio'];
  framingMode: FramingMode;
  captionStyle: string;
  enableMicroSfx: boolean;
  enableVoiceDenoise: boolean;
  censorProfanity: boolean;
  cropOffset?: number;
}

interface EditorSidebarProps {
  captionsEnabled: boolean;
  onToggleCaptions: (enabled: boolean) => void;
  faceCenteringEnabled: boolean;
  onToggleFaceCentering: (enabled: boolean) => void;
  bRollEnabled?: boolean;
  onToggleBRoll?: (enabled: boolean) => void;
  /** Number of B-roll segments detected in this clip (0 = nothing detected) */
  bRollSegmentCount?: number;
  enableMicroSfx?: boolean;
  onToggleMicroSfx?: (enabled: boolean) => void;
  enableVoiceDenoise?: boolean;
  onToggleVoiceDenoise?: (enabled: boolean) => void;
  censorProfanity?: boolean;
  onToggleCensorProfanity?: (enabled: boolean) => void;

  onExport: (opts: ExportOptions) => void;
  isExporting: boolean;
  onRerender?: (opts: ExportOptions) => Promise<void> | void;
  isRerendering?: boolean;
  clipId?: string;
  words?: Array<{ word: string; start: number; end: number }>;
  clipMeta?: {
    id?: string;
    title?: string;
    duration?: number;
    viralityScore?: number;
    intent?: string;
    hookText?: string;
    category?: string;
  };
  // Studio properties
  captionStyle: string;
  onChangeCaptionStyle: (style: string) => void;
  captionFontSize?: number;
  onChangeCaptionFontSize?: (size: number) => void;
  captionPosition?: 'bottom' | 'middle' | 'top';
  onChangeCaptionPosition?: (pos: 'bottom' | 'middle' | 'top') => void;
  captionYPercent?: number;
  onChangeCaptionYPercent?: (y: number) => void;
  captionColor?: string;
  onChangeCaptionColor?: (color: string) => void;
  cropOffset: number;
  onChangeCropOffset: (offset: number) => void;
  framingMode: FramingMode;
  onChangeFramingMode: (mode: FramingMode) => void;
  thumbnailTime: number | null;
  onSelectThumbnailTime: () => void;
  thumbnailTitle: string;
  onChangeThumbnailTitle: (title: string) => void;
  readinessScore: number;
  socialPreviewMode: 'tiktok' | 'youtube' | 'instagram' | 'none';
  onChangeSocialPreviewMode: (mode: 'tiktok' | 'youtube' | 'instagram') => void;
  aspectRatio?: ExportOptions['aspectRatio'];
  onChangeAspectRatio?: (aspect: ExportOptions['aspectRatio']) => void;
}

const ASPECT_RATIOS: { label: string; value: ExportOptions['aspectRatio']; desc: string; icon: string }[] = [
  { label: '1080-1920', value: '1080-1920', desc: 'Shorts · Reels · TikTok', icon: '📱' },
  { label: '1920-1080', value: '1920-1080', desc: 'YouTube · Desktop', icon: '🖥️' },
];

const FRAMING_PRESETS: {
  id: FramingMode;
  name: string;
  tag: string;
  desc: string;
  available?: boolean;
  accent: string;
  accentBg: string;
  preview: string;
}[] = [
  {
    id: 'smart_crop',
    name: 'Smart Crop',
    tag: 'Dynamic Track',
    desc: 'AI-driven center crop. The active speaker is always framed perfectly in the 1080-1920 window.',
    accent: 'text-primary',
    accentBg: 'bg-primary/10 border-primary/40',
    preview: '🎯',
  },
  {
    id: 'fit_letterbox',
    name: 'Letterbox Fit',
    tag: 'Reference Fit',
    desc: 'Uncropped 16:9 video centered with clean black letterbox padding and captions in the bottom black bar.',
    accent: 'text-amber-400',
    accentBg: 'bg-amber-500/10 border-amber-500/40',
    preview: '📱',
  },
  {
    id: 'fit_headline',
    name: '1080-1920 Fit + Headline',
    tag: 'PeakCut Card',
    desc: 'Uncropped video centered inside 1080-1920 canvas with bold top viral headline and bottom subtitles.',
    accent: 'text-emerald-400',
    accentBg: 'bg-emerald-500/10 border-emerald-500/40',
    preview: '📱',
  },
  {
    id: 'split_stack',
    name: 'Split Stack',
    tag: 'Gaming / IRL',
    desc: 'Facecam stacked on top of gameplay. 30% face / 70% game — the classic streaming layout.',
    accent: 'text-violet-400',
    accentBg: 'bg-violet-500/10 border-violet-500/40',
    preview: '🎮',
  },
  {
    id: 'ambient_blur',
    name: 'Ambient Blur',
    tag: 'Cinematic',
    desc: 'Full-bleed blurred background fills the frame. Foreground video centered and crisp — no black bars.',
    accent: 'text-sky-400',
    accentBg: 'bg-sky-500/10 border-sky-500/40',
    preview: '🌫️',
  },
  {
    id: 'face_focus',
    name: 'Face Focus',
    tag: 'Podcast / Sports',
    desc: 'Tight dynamic zoom on the speaker\'s face. Auto punch-in on emotion peaks.',
    available: false,
    accent: 'text-amber-400',
    accentBg: 'bg-amber-500/10 border-amber-500/40',
    preview: '🔍',
  },
];

const CAPTION_THEMES = [
  { id: 'Submagic', name: 'Submagic', desc: 'Bold, pink accents & emojis', style: 'text-[#ec4899] font-black' },
  { id: 'TikTok', name: 'TikTok Style', desc: 'High contrast yellow stroke', style: 'text-[#facc15] font-black tracking-tight' },
  { id: 'Hormozi', name: 'Alex Hormozi', desc: 'Yellow italic pop & rotation', style: 'text-[#eab308] font-black italic' },
  { id: 'hormozi_pop', name: 'Hormozi Pop', desc: '128% tilt bounce impact', style: 'text-[#facc15] font-black italic uppercase' },
  { id: 'neon_bounce', name: 'Neon Bounce', desc: 'Cyan glow pulse + 120% pop', style: 'text-[#22d3ee] font-black tracking-wide' },
  { id: 'clean_minimal', name: 'Clean Minimal', desc: 'Calm cross-fade, zero bounce', style: 'text-slate-100 font-semibold' },
  { id: 'MrBeast', name: 'MrBeast Neon', desc: 'Neon green bold outline', style: 'text-[#22c55e] font-black uppercase' },
  { id: 'Neon', name: 'Cyber Neon', desc: 'Electric cyan glow effect', style: 'text-[#00ffff] font-black tracking-wider' },
  { id: 'Minimal', name: 'Minimalist', desc: 'Clean, elegant, white subtitle', style: 'text-white font-medium' },
];

const ACCENT_COLORS = [
  { label: 'Pink', value: '#ec4899', bg: 'bg-[#ec4899]' },
  { label: 'Yellow', value: '#facc15', bg: 'bg-[#facc15]' },
  { label: 'Neon Green', value: '#22c55e', bg: 'bg-[#22c55e]' },
  { label: 'Cyan', value: '#06b6d4', bg: 'bg-[#06b6d4]' },
  { label: 'Sunset', value: '#f97316', bg: 'bg-[#f97316]' },
  { label: 'White', value: '#ffffff', bg: 'bg-white' },
];

const VALID_FRAMING_MODES: readonly FramingMode[] = [
  'smart_crop',
  'fit_letterbox',
  'fit_headline',
  'split_stack',
  'ambient_blur',
  'face_focus',
];

function resolveStorage<T>(storage?: T | null): T | Storage | null {
  if (storage !== undefined) return storage;
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function normalizeRecipe(raw: unknown): EditorRecipe | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const name = typeof rec.name === 'string' ? rec.name.trim() : '';
  if (!name) return null;

  const aspectRatio: ExportOptions['aspectRatio'] =
    rec.aspectRatio === '1920-1080' || rec.aspectRatio === '16:9' || rec.aspectRatio === '1920x1080'
      ? '1920-1080'
      : '1080-1920';

  let framingMode: FramingMode = 'smart_crop';
  if (rec.framingMode === 'fit_blur') {
    framingMode = 'ambient_blur';
  } else if (
    typeof rec.framingMode === 'string' &&
    (VALID_FRAMING_MODES as readonly string[]).includes(rec.framingMode)
  ) {
    framingMode = rec.framingMode as FramingMode;
  }

  const rawCaptionStyle = typeof rec.captionStyle === 'string' ? rec.captionStyle.trim().toLowerCase() : '';
  const matchedTheme = CAPTION_THEMES.find(t => t.id.toLowerCase() === rawCaptionStyle);
  const captionStyle = matchedTheme ? matchedTheme.id : 'Submagic';

  return {
    name,
    aspectRatio,
    framingMode,
    captionStyle,
    enableMicroSfx: Boolean(rec.enableMicroSfx),
    enableVoiceDenoise: Boolean(rec.enableVoiceDenoise),
    censorProfanity: Boolean(rec.censorProfanity),
  };
}

export function loadRecipesFromStorage(storage?: Pick<Storage, 'getItem'> | null): EditorRecipe[] {
  const store = resolveStorage(storage);
  if (!store) return [];
  try {
    const raw = store.getItem(RECIPES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const recipes: EditorRecipe[] = [];
    for (const item of parsed) {
      const normalized = normalizeRecipe(item);
      if (!normalized) continue;
      const key = normalized.name.trim().toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      recipes.push(normalized);
    }
    return recipes;
  } catch {
    return [];
  }
}

export function saveRecipeToStorage(
  recipe: EditorRecipe,
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
): EditorRecipe[] {
  const store = resolveStorage(storage);
  const existing = loadRecipesFromStorage(store);
  const normalized = normalizeRecipe(recipe);
  if (!normalized) return existing;

  const targetKey = normalized.name.trim().toLowerCase();
  const next = [normalized, ...existing.filter(r => r.name.trim().toLowerCase() !== targetKey)];
  if (store) {
    try {
      store.setItem(RECIPES_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage write errors (QuotaExceededError / SecurityError)
    }
  }
  return next;
}

export function deleteRecipeFromStorage(
  name: string,
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
): EditorRecipe[] {
  const store = resolveStorage(storage);
  const existing = loadRecipesFromStorage(store);
  const targetKey = typeof name === 'string' ? name.trim().toLowerCase() : '';
  if (!targetKey) return existing;

  const next = existing.filter(r => r.name.trim().toLowerCase() !== targetKey);
  if (store) {
    try {
      store.setItem(RECIPES_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage write errors (QuotaExceededError / SecurityError)
    }
  }
  return next;
}

export const EditorSidebar: React.FC<EditorSidebarProps> = ({
  captionsEnabled,
  onToggleCaptions,
  faceCenteringEnabled,
  onToggleFaceCentering,
  bRollEnabled = false,
  onToggleBRoll = () => {},
  bRollSegmentCount = 0,
  enableMicroSfx,
  onToggleMicroSfx,
  enableVoiceDenoise,
  onToggleVoiceDenoise,
  censorProfanity,
  onToggleCensorProfanity,
  onExport,
  isExporting,
  onRerender,
  isRerendering = false,
  clipId,
  words = [],
  clipMeta,
  captionStyle,
  onChangeCaptionStyle,
  captionFontSize = 28,
  onChangeCaptionFontSize,
  captionPosition = 'bottom',
  onChangeCaptionPosition,
  captionYPercent,
  onChangeCaptionYPercent,
  captionColor,
  onChangeCaptionColor,
  cropOffset,
  onChangeCropOffset,
  framingMode,
  onChangeFramingMode,
  thumbnailTime,
  onSelectThumbnailTime,
  thumbnailTitle,
  onChangeThumbnailTitle,
  readinessScore,
  socialPreviewMode,
  onChangeSocialPreviewMode,
  aspectRatio: controlledAspect,
  onChangeAspectRatio,
}) => {
  const [activeTab, setActiveTab] = useState<'ai' | 'captions' | 'crop' | 'publish'>('ai');
  const [internalAspect, setInternalAspect] = useState<ExportOptions['aspectRatio']>('1080-1920');
  const [quality, setQuality] = useState<ExportOptions['quality']>('high');
  const [internalMicroSfx, setInternalMicroSfx] = useState(false);
  const [internalVoiceDenoise, setInternalVoiceDenoise] = useState(false);
  const [internalCensorProfanity, setInternalCensorProfanity] = useState(false);
  const [exportPackBusy, setExportPackBusy] = useState<string | null>(null);
  const [copiedHookPack, setCopiedHookPack] = useState(false);

  const handleDownloadAsset = useCallback(async (kind: 'srt' | 'vtt' | 'xml') => {
    if (!clipId || exportPackBusy) return;
    setExportPackBusy(kind);
    try {
      const endpoint =
        kind === 'xml'
          ? `/api/video/clips/${encodeURIComponent(clipId)}/xml`
          : `/api/video/clips/${encodeURIComponent(clipId)}/subtitles?format=${kind}`;
      const res = await authFetch(endpoint);
      if (!res.ok) return;
      const blob = await res.blob();
      const href = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = href;
      a.download = kind === 'xml' ? `clip-${clipId}.fcpxml` : `clip-${clipId}.${kind}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(href);
    } finally {
      setExportPackBusy(null);
    }
  }, [clipId, exportPackBusy]);

  const handleCopyHookPack = useCallback(async () => {
    const title = (clipMeta?.title || 'Viral Clip').trim();
    const hook = (clipMeta?.hookText || '').trim();
    const text = [title, hook, '#shorts #reels #viral'].filter(Boolean).join('\n\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopiedHookPack(true);
      setTimeout(() => setCopiedHookPack(false), 1800);
    } catch {}
  }, [clipMeta]);
  const [recipes, setRecipes] = useState<EditorRecipe[]>([]);
  const [recipeName, setRecipeName] = useState('');

  useEffect(() => {
    setRecipes(loadRecipesFromStorage());
  }, []);

  const aspectRatio = controlledAspect ?? internalAspect;
  const setAspectRatio = (val: ExportOptions['aspectRatio']) => {
    setInternalAspect(val);
    if (onChangeAspectRatio) onChangeAspectRatio(val);
  };

  const effectiveMicroSfx = enableMicroSfx ?? internalMicroSfx;
  const effectiveVoiceDenoise = enableVoiceDenoise ?? internalVoiceDenoise;
  const effectiveCensorProfanity = censorProfanity ?? internalCensorProfanity;

  const handleToggleMicroSfx = (enabled: boolean) => {
    setInternalMicroSfx(enabled);
    onToggleMicroSfx?.(enabled);
  };

  const handleToggleVoiceDenoise = (enabled: boolean) => {
    setInternalVoiceDenoise(enabled);
    onToggleVoiceDenoise?.(enabled);
  };

  const handleToggleCensorProfanity = (enabled: boolean) => {
    setInternalCensorProfanity(enabled);
    onToggleCensorProfanity?.(enabled);
  };

  const handleSaveRecipe = () => {
    const trimmed = recipeName.trim();
    if (!trimmed) return;
    const next = saveRecipeToStorage({
      name: trimmed,
      aspectRatio,
      framingMode,
      captionStyle,
      enableMicroSfx: effectiveMicroSfx,
      enableVoiceDenoise: effectiveVoiceDenoise,
      censorProfanity: effectiveCensorProfanity,
      cropOffset,
    });
    setRecipes(next);
    setRecipeName('');
  };

  const handleApplyRecipe = (recipe: EditorRecipe) => {
    setAspectRatio(recipe.aspectRatio);
    onChangeFramingMode(recipe.framingMode);
    onChangeCaptionStyle(recipe.captionStyle);
    handleToggleMicroSfx(recipe.enableMicroSfx);
    handleToggleVoiceDenoise(recipe.enableVoiceDenoise);
    handleToggleCensorProfanity(recipe.censorProfanity);
    if (typeof recipe.cropOffset === 'number' && Number.isFinite(recipe.cropOffset)) {
      onChangeCropOffset(recipe.cropOffset);
    }
  };

  const handleDeleteRecipe = (name: string) => {
    const next = deleteRecipeFromStorage(name);
    setRecipes(next);
  };

  const handleExport = () => onExport({
    aspectRatio,
    quality,
    format: 'mp4',
    framingMode: aspectRatio === '1920-1080' ? 'widescreen' : framingMode,
    cropOffset: aspectRatio === '1920-1080' ? 0 : cropOffset,
  });

  const formatDuration = (s?: number) => {
    if (!s) return '--';
    return `${Math.floor(s / 60)}m ${Math.floor(s % 60)}s`;
  };

  // Retention & Virality Index Calculation via @excerpt/clipping-core RetentionPredictor
  const effectiveWords = words || [];
  const effectiveDuration = clipMeta?.duration && clipMeta.duration > 0 ? clipMeta.duration : 30;
  const initialHook = (clipMeta?.viralityScore ?? 75) / 100;

  const retentionMetrics: RetentionCurveResult = useMemo(() => {
    return RetentionPredictor.predictRetention({
      durationSec: effectiveDuration,
      words: effectiveWords,
      initialHookScore: Math.max(0.1, Math.min(1.0, initialHook)),
    });
  }, [effectiveDuration, effectiveWords, initialHook]);

  const wpm = Math.round(retentionMetrics.pacingMetrics.wordsPerMinute);
  const pacingBadge = useMemo(() => {
    if (wpm < 130) {
      return { label: 'Slow · Trim Pauses', color: 'text-amber-300 bg-amber-500/10 border-amber-500/30' };
    }
    if (wpm > 185) {
      return { label: 'Fast · High Density', color: 'text-cyan-300 bg-cyan-500/10 border-cyan-500/30' };
    }
    return { label: 'Optimal Viral Cadence', color: 'text-emerald-400 bg-emerald-500/10 border-emerald-500/30' };
  }, [wpm]);

  // Sparkline SVG path generation
  const sparklineWidth = 260;
  const sparklineHeight = 56;
  const padTop = 6;
  const padBottom = 6;
  const usableHeight = sparklineHeight - padTop - padBottom;

  const { sparklineLineD, sparklineAreaD, hookMarkerX, hookMarkerY } = useMemo(() => {
    const curve = retentionMetrics.retentionCurve;
    if (!curve || curve.length === 0) {
      return { sparklineLineD: '', sparklineAreaD: '', hookMarkerX: null, hookMarkerY: null };
    }

    const maxT = Math.max(1, effectiveDuration);
    const points = curve.map(pt => {
      const x = (pt.timeSec / maxT) * sparklineWidth;
      const y = padTop + (1 - Math.max(0, Math.min(100, pt.retentionPct)) / 100) * usableHeight;
      return { x, y, t: pt.timeSec };
    });

    const lineD = points.map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
    const areaD = `${lineD} L ${sparklineWidth},${sparklineHeight} L 0,${sparklineHeight} Z`;

    const hookT = Math.min(3.0, maxT);
    const hookX = (hookT / maxT) * sparklineWidth;
    const hookPoint = points.find(p => p.t >= 3.0) || points[points.length - 1];
    const hookY = hookPoint ? hookPoint.y : padTop + usableHeight * 0.3;

    return {
      sparklineLineD: lineD,
      sparklineAreaD: areaD,
      hookMarkerX: hookX,
      hookMarkerY: hookY,
    };
  }, [retentionMetrics, effectiveDuration, usableHeight]);

  // Social metadata 1-click copy logic
  const [copyingPlatform, setCopyingPlatform] = useState<string | null>(null);
  const [copiedPlatform, setCopiedPlatform] = useState<string | null>(null);
  const [socialBundleCache, setSocialBundleCache] = useState<SocialMetadataBundle | null>(null);

  const getOrFetchBundle = useCallback(async (): Promise<SocialMetadataBundle> => {
    if (socialBundleCache) return socialBundleCache;
    const effectiveId = clipId || clipMeta?.id;
    if (effectiveId) {
      try {
        const bundle = await getClipSocialMetadata(effectiveId);
        setSocialBundleCache(bundle);
        return bundle;
      } catch (err) {
        console.warn('[EditorSidebar]: Failed to fetch social metadata from API, using client fallback:', err);
      }
    }
    const title = clipMeta?.title || 'Must-Watch Moment';
    const hook = clipMeta?.hookText || title;
    const fallback: SocialMetadataBundle = {
      tiktok: {
        headline: title,
        caption: `${hook}\n\nWait until the end... You won't believe what happens next! 🔥 Follow for more moments.`,
        hashtags: ['#viral', '#fyp', '#trending', '#foryou', '#mindblown'],
        callToAction: 'Follow for part 2!',
        recommendedCoverFrameSec: 1.5,
      },
      youtubeShorts: {
        headline: title,
        caption: `${title}\n\n${hook}\n\nSubscribe for more daily short-form highlights!`,
        hashtags: ['#shorts', '#viral', '#trending', '#highlights'],
        callToAction: 'Subscribe for more highlights!',
        recommendedCoverFrameSec: 1.5,
      },
      instagramReels: {
        headline: title,
        caption: `${title} 🚀\n\n${hook}\n\nSave this for later and share with someone who needs to see this! 👇`,
        hashtags: ['#reels', '#viral', '#trending', '#explorepage', '#reelsinstagram'],
        callToAction: 'Save and share!',
        recommendedCoverFrameSec: 1.5,
      },
      suggestedStickers: ['🔥', '👀', '👇'],
    };
    setSocialBundleCache(fallback);
    return fallback;
  }, [socialBundleCache, clipId, clipMeta]);

  const handleCopyPlatform = useCallback(async (platform: 'tiktok' | 'youtubeShorts' | 'instagramReels') => {
    setCopyingPlatform(platform);
    try {
      const bundle = await getOrFetchBundle();
      let text = '';
      if (platform === 'tiktok') {
        text = `${bundle.tiktok.headline}\n\n${bundle.tiktok.caption}\n\n${bundle.tiktok.hashtags.join(' ')}`;
      } else if (platform === 'youtubeShorts') {
        text = `${bundle.youtubeShorts.headline}\n\n${bundle.youtubeShorts.caption}\n\n${bundle.youtubeShorts.hashtags.join(' ')}`;
      } else if (platform === 'instagramReels') {
        text = `${bundle.instagramReels.caption}\n\n${bundle.instagramReels.hashtags.join(' ')}`;
      }

      if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      }
      setCopiedPlatform(platform);
      setTimeout(() => {
        setCopiedPlatform(prev => (prev === platform ? null : prev));
      }, 2500);
    } catch (err) {
      console.error('[EditorSidebar]: Failed to copy to clipboard:', err);
    } finally {
      setCopyingPlatform(null);
    }
  }, [getOrFetchBundle]);

  return (
    <aside aria-label="Clip Studio Controls" className="w-full h-full bg-[#0a0f1a] border-l border-[#1a2235] flex flex-col overflow-hidden">
      {/* Header */}
      <div className="px-6 py-4 border-b border-[#1a2235] bg-[#0d1425]/80 shrink-0">
        <div className="flex items-center gap-2 mb-1">
          <Sparkles size={14} className="text-primary" aria-hidden="true" />
          <h2 className="text-sm font-black text-[#e0e5f6] uppercase tracking-widest">Clip Studio</h2>
        </div>
          <p className="text-[9px] text-slate-400 uppercase tracking-widest font-semibold">Review, refine, export</p>
      </div>

      {/* Tab Selectors */}
      <div className="grid grid-cols-4 border-b border-[#1a2235] bg-[#0d1425]/40 p-1 gap-1 shrink-0">
        {(['ai', 'captions', 'crop', 'publish'] as const).map(tab => (
          <button
            key={tab}
            type="button"
            onClick={() => setActiveTab(tab)}
            className={`py-2 text-[9px] font-black uppercase tracking-wider rounded-lg transition-all ${
              activeTab === tab
                ? 'bg-primary/10 text-primary border border-primary/20 shadow-md'
                : 'text-slate-300 hover:text-white hover:bg-white/5 border border-transparent'
            }`}
          >
            {tab}
          </button>
        ))}
      </div>

      {/* Tab Panels */}
      <div className="flex-grow overflow-y-auto custom-scrollbar px-6 py-5 space-y-6">
        {activeTab === 'ai' && (
          <div className="space-y-6">
            {/* Metadata */}
            {clipMeta && (
              <div className="p-4 rounded-2xl bg-[#111827] border border-[#1f2937] space-y-3">
                <p className="text-sm font-bold text-[#e0e5f6] truncate">{clipMeta.title}</p>
                <div className="grid grid-cols-2 gap-2">
                  {clipMeta.duration !== undefined && (
                    <div className="flex items-center gap-2">
                      <Clock size={10} className="text-slate-400" aria-hidden="true" />
                      <span className="text-[10px] text-slate-300 font-bold">{formatDuration(clipMeta.duration)}</span>
                    </div>
                  )}
                  {clipMeta.viralityScore !== undefined && (
                    <div className="flex items-center gap-2">
                      <TrendingUp size={10} className="text-primary" aria-hidden="true" />
                      <span className="text-[10px] text-primary font-bold">{clipMeta.viralityScore}% viral</span>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Audience Retention & Virality Index Visualizer */}
            <div className="p-4 rounded-2xl bg-[#0d1424] border border-[#1f293d] space-y-3.5 shadow-sm">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="p-1.5 rounded-lg bg-primary/10 text-primary">
                    <Activity size={14} aria-hidden="true" />
                  </span>
                  <span className="text-xs font-black uppercase tracking-wider text-white">
                    Audience Retention & Virality
                  </span>
                </div>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-black bg-primary/15 text-primary border border-primary/30">
                  {Math.round(retentionMetrics.viralityIndex)}/100 Viral Index
                </span>
              </div>

              {/* 3 Metrics Grid: Hook, Retention, Pacing */}
              <div className="grid grid-cols-3 gap-2">
                {/* 3s Hook */}
                <div className="p-2.5 rounded-xl bg-[#111827] border border-white/5 space-y-1">
                  <div className="flex items-center gap-1 text-[9px] font-bold text-slate-400 uppercase tracking-wider">
                    <Flame size={10} className="text-amber-400" />
                    <span>3s Hook</span>
                  </div>
                  <p className="text-sm font-black text-white">
                    {retentionMetrics.hookDropoff3sPct.toFixed(1)}%
                  </p>
                  <span className="text-[8px] font-semibold text-slate-400 block truncate">
                    {retentionMetrics.hookDropoff3sPct >= 75 ? '🔥 Punchy Hook' : 'Steady Hook'}
                  </span>
                </div>

                {/* Avg Retention */}
                <div className="p-2.5 rounded-xl bg-[#111827] border border-white/5 space-y-1">
                  <div className="flex items-center gap-1 text-[9px] font-bold text-slate-400 uppercase tracking-wider">
                    <TrendingUp size={10} className="text-emerald-400" />
                    <span>Avg Retention</span>
                  </div>
                  <p className="text-sm font-black text-white">
                    {retentionMetrics.averageRetentionPct.toFixed(1)}%
                  </p>
                  <span className="text-[8px] font-semibold text-slate-400 block truncate">
                    {retentionMetrics.averageRetentionPct >= 60 ? '⚡ High Hold' : 'Average'}
                  </span>
                </div>

                {/* Pacing */}
                <div className="p-2.5 rounded-xl bg-[#111827] border border-white/5 space-y-1">
                  <div className="flex items-center gap-1 text-[9px] font-bold text-slate-400 uppercase tracking-wider">
                    <Gauge size={10} className="text-cyan-400" />
                    <span>Pacing</span>
                  </div>
                  <p className="text-sm font-black text-white">
                    {wpm} <span className="text-[9px] font-normal text-slate-400">WPM</span>
                  </p>
                  <span className={`text-[8px] font-bold px-1 py-0.5 rounded border inline-block truncate max-w-full ${pacingBadge.color}`}>
                    {pacingBadge.label}
                  </span>
                </div>
              </div>

              {/* Sparkline Retention Curve */}
              <div className="space-y-1.5 pt-1">
                <div className="flex items-center justify-between text-[9px] text-slate-400 font-mono">
                  <span>Retention Curve R(t)</span>
                  <span className="text-amber-400 font-bold">3s Decision Gate</span>
                </div>
                <div className="relative w-full h-14 rounded-xl bg-[#090d16] border border-white/5 p-1 flex items-center justify-center overflow-hidden">
                  <svg
                    viewBox={`0 0 ${sparklineWidth} ${sparklineHeight}`}
                    className="w-full h-full overflow-visible"
                    preserveAspectRatio="none"
                    aria-label="Audience retention curve chart"
                  >
                    <defs>
                      <linearGradient id="retentionGrad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#6366f1" stopOpacity="0.4" />
                        <stop offset="100%" stopColor="#6366f1" stopOpacity="0.0" />
                      </linearGradient>
                    </defs>

                    {/* Area fill */}
                    {sparklineAreaD && (
                      <path d={sparklineAreaD} fill="url(#retentionGrad)" />
                    )}

                    {/* Retention Line */}
                    {sparklineLineD && (
                      <path
                        d={sparklineLineD}
                        fill="none"
                        stroke="#818cf8"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    )}

                    {/* 3s Hook Marker Line */}
                    {hookMarkerX !== null && (
                      <>
                        <line
                          x1={hookMarkerX}
                          y1="0"
                          x2={hookMarkerX}
                          y2={sparklineHeight}
                          stroke="#f59e0b"
                          strokeWidth="1.5"
                          strokeDasharray="2 2"
                        />
                        <circle cx={hookMarkerX} cy={hookMarkerY} r="3" fill="#f59e0b" />
                      </>
                    )}
                  </svg>
                </div>
              </div>
            </div>

            {/* AI Settings */}
            <div className="space-y-5">
              <div className="text-[9px] text-slate-400 font-black uppercase tracking-[0.2em]">Clip settings</div>
              
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="p-2 rounded-lg bg-[#1a2235] text-primary">
                    <Type size={15} aria-hidden="true" />
                  </div>
                  <div>
                    <span className="text-sm font-bold text-[#e0e5f6] block">Captions Overlay</span>
                    <span className="text-[9px] text-slate-400 block font-medium">Word-highlight style subtitle</span>
                  </div>
                </div>
                <Switch aria-label="Toggle captions overlay" checked={captionsEnabled} onCheckedChange={onToggleCaptions} />
              </div>

              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="p-2 rounded-lg bg-[#1a2235] text-emerald-400">
                    <Maximize size={15} aria-hidden="true" />
                  </div>
                  <div>
                    <span className="text-sm font-bold text-[#e0e5f6] block">Face Tracking</span>
                    <span className="text-[9px] text-slate-400 block font-medium">Maintains speaker frame auto-centering</span>
                  </div>
                </div>
                <Switch aria-label="Toggle face tracking auto-centering" checked={faceCenteringEnabled} onCheckedChange={onToggleFaceCentering} />
              </div>

              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="p-2 rounded-lg bg-[#1a2235] text-pink-400">
                    <Wand2 size={15} aria-hidden="true" />
                  </div>
                  <div>
                    <span className="text-sm font-bold text-[#e0e5f6] block">Context B-Roll</span>
                    <div className="flex items-center gap-1.5 mt-0.5">
                      <span className="text-[9px] text-slate-400 font-medium">
                        {bRollSegmentCount > 0
                          ? `${bRollSegmentCount} segment${bRollSegmentCount > 1 ? 's' : ''} detected`
                          : 'No B-roll detected'}
                      </span>
                      {bRollSegmentCount > 0 && (
                        <span className="px-1 py-0.5 rounded text-[8px] font-black bg-pink-500/20 text-pink-400 leading-none">
                          {bRollSegmentCount}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
                <Switch
                  aria-label={bRollSegmentCount > 0 ? 'Toggle B-roll removal' : 'No B-roll detected in this clip'}
                  checked={bRollEnabled}
                  onCheckedChange={onToggleBRoll}
                  disabled={bRollSegmentCount === 0}
                />
              </div>

              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="p-2 rounded-lg bg-[#1a2235] text-amber-400">
                    <Sparkles size={15} aria-hidden="true" />
                  </div>
                  <div>
                    <span className="text-sm font-bold text-[#e0e5f6] block">Micro SFX</span>
                    <span className="text-[9px] text-slate-400 block font-medium">Subtle kinetic transition accents</span>
                  </div>
                </div>
                <Switch
                  aria-label="Toggle micro SFX"
                  checked={effectiveMicroSfx}
                  onCheckedChange={handleToggleMicroSfx}
                />
              </div>

              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="p-2 rounded-lg bg-[#1a2235] text-cyan-400">
                    <Volume2 size={15} aria-hidden="true" />
                  </div>
                  <div>
                    <span className="text-sm font-bold text-[#e0e5f6] block">Voice Denoise (afftdn)</span>
                    <span className="text-[9px] text-slate-400 block font-medium">FFT noise floor cleanup</span>
                  </div>
                </div>
                <Switch
                  aria-label="Toggle voice denoise"
                  checked={effectiveVoiceDenoise}
                  onCheckedChange={handleToggleVoiceDenoise}
                />
              </div>

              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="p-2 rounded-lg bg-[#1a2235] text-rose-400">
                    <ShieldAlert size={15} aria-hidden="true" />
                  </div>
                  <div>
                    <span className="text-sm font-bold text-[#e0e5f6] block">Censor Profanity</span>
                    <span className="text-[9px] text-slate-400 block font-medium">Mask explicit words in captions</span>
                  </div>
                </div>
                <Switch
                  aria-label="Toggle censor profanity"
                  checked={effectiveCensorProfanity}
                  onCheckedChange={handleToggleCensorProfanity}
                />
              </div>

            </div>

            {/* Recipes Presets */}
            <div className="p-4 rounded-2xl bg-[#111827] border border-[#1f2937] space-y-3">
              <div className="flex items-center justify-between">
                <div className="text-[9px] text-slate-400 font-black uppercase tracking-[0.2em] flex items-center gap-1.5">
                  <BookmarkPlus size={11} className="text-primary" aria-hidden="true" />
                  <span>Recipes</span>
                </div>
                <span className="text-[9px] text-slate-400 font-mono">{recipes.length} saved</span>
              </div>

              <div className="flex items-center gap-2">
                <input
                  type="text"
                  aria-label="Recipe name"
                  placeholder="Recipe name..."
                  value={recipeName}
                  onChange={(e) => setRecipeName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleSaveRecipe();
                    }
                  }}
                  className="flex-1 min-w-0 h-8 px-2.5 rounded-lg bg-white/5 border border-white/10 text-xs text-white placeholder:text-slate-400 focus:outline-none focus:border-primary/50"
                />
                <button
                  type="button"
                  onClick={handleSaveRecipe}
                  disabled={!recipeName.trim()}
                  className="h-8 px-3 rounded-lg bg-primary/15 hover:bg-primary/25 border border-primary/40 text-[10px] font-black uppercase tracking-wider text-primary disabled:opacity-40 disabled:cursor-not-allowed transition-all shrink-0"
                >
                  Save Recipe
                </button>
              </div>

              {recipes.length > 0 ? (
                <div className="space-y-1.5 pt-1">
                  {recipes.map(recipe => (
                    <div
                      key={recipe.name.trim().toLowerCase()}
                      className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl bg-[#0d1425] border border-white/5"
                    >
                      <div className="min-w-0 flex-1">
                        <span className="text-xs font-bold text-[#e0e5f6] block truncate">{recipe.name}</span>
                        <span className="text-[9px] text-slate-400 block truncate">
                          {recipe.aspectRatio} · {recipe.captionStyle}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleApplyRecipe(recipe)}
                          className="px-2 py-1 rounded-md bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/30 text-[10px] font-bold text-emerald-300 transition-all"
                        >
                          Apply
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteRecipe(recipe.name)}
                          aria-label={`Delete recipe ${recipe.name}`}
                          className="px-2 py-1 rounded-md bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/30 text-[10px] font-bold text-rose-300 transition-all flex items-center gap-1"
                        >
                          <Trash2 size={11} aria-hidden="true" />
                          <span>Delete</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-[10px] text-slate-400">
                  Save your current aspect, framing, caption style, and audio settings as a reusable preset.
                </p>
              )}
            </div>

            {/* Aspect ratios */}
            <div className="space-y-3">
              <div className="text-[9px] text-slate-400 font-black uppercase tracking-[0.2em]">Aspect Ratio</div>
              <div className="grid grid-cols-3 gap-2">
                {ASPECT_RATIOS.map(r => (
                  <button
                    key={r.value}
                    type="button"
                    onClick={() => setAspectRatio(r.value)}
                    className={`flex flex-col items-center gap-1 p-2.5 rounded-xl border text-center transition-all ${
                      aspectRatio === r.value
                        ? 'bg-primary/10 border-primary/50 text-primary'
                        : 'bg-[#111827] border-[#1f2937] text-slate-300 hover:border-slate-500'
                    }`}
                  >
                    <span className="text-base leading-none" aria-hidden="true">{r.icon}</span>
                    <span className="text-[10px] font-black">{r.label}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {activeTab === 'captions' && (
          <div className="space-y-6">
            {/* Master Caption Toggle */}
            <div className="p-4 rounded-2xl bg-[#111827] border border-[#1f2937] space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className={`p-2 rounded-lg ${captionsEnabled ? 'bg-primary/20 text-primary' : 'bg-white/5 text-slate-400'}`}>
                    <Type size={16} aria-hidden="true" />
                  </div>
                  <div>
                    <span className="text-sm font-bold text-[#e0e5f6] block">
                      {captionsEnabled ? 'Captions Active' : 'Captions Removed'}
                    </span>
                    <span className="text-[10px] text-slate-300 block">
                      {captionsEnabled ? 'Animated text overlaid on video' : 'Clean video without captions'}
                    </span>
                  </div>
                </div>
                <Switch aria-label="Toggle animated captions" checked={captionsEnabled} onCheckedChange={onToggleCaptions} />
              </div>

              <div className="flex gap-2 pt-2 border-t border-white/5">
                <button
                  type="button"
                  onClick={() => onToggleCaptions(false)}
                  className={`flex-1 py-1.5 px-3 rounded-lg text-xs font-bold transition-all ${
                    !captionsEnabled
                      ? 'bg-red-500/20 text-red-400 border border-red-500/40'
                      : 'bg-white/5 text-slate-300 hover:text-white hover:bg-white/10'
                  }`}
                >
                  Remove Captions
                </button>
                <button
                  type="button"
                  onClick={() => onToggleCaptions(true)}
                  className={`flex-1 py-1.5 px-3 rounded-lg text-xs font-bold transition-all ${
                    captionsEnabled
                      ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/40'
                      : 'bg-white/5 text-slate-300 hover:text-white hover:bg-white/10'
                  }`}
                >
                  Add Captions
                </button>
              </div>
            </div>

            {captionsEnabled ? (
              <>
                <div className="text-[9px] text-slate-400 font-black uppercase tracking-[0.2em] flex items-center gap-2">
                  <Type size={11} aria-hidden="true" />
                  Choose Caption Style
                </div>

                <div className="space-y-3">
                  {CAPTION_THEMES.map(theme => (
                    <button
                      key={theme.id}
                      type="button"
                      onClick={() => onChangeCaptionStyle(theme.id)}
                      className={`w-full p-4 rounded-xl border text-left flex items-center justify-between transition-all ${
                        captionStyle === theme.id
                          ? 'bg-primary/10 border-primary/40 text-primary'
                          : 'bg-[#111827] border-[#1f2937] text-white/90 hover:border-slate-500'
                      }`}
                    >
                      <div>
                        <span className="text-xs font-bold block">{theme.name}</span>
                        <span className="text-[9px] text-slate-300 block mt-0.5">{theme.desc}</span>
                      </div>
                      <span className={`text-sm font-bold uppercase ${theme.style}`}>Style</span>
                    </button>
                  ))}
                </div>

                {/* Caption Position */}
                <div className="space-y-2 pt-2 border-t border-white/5">
                  <div className="flex justify-between items-center text-[10px] font-bold">
                    <span className="text-slate-400 uppercase tracking-wider">Vertical Position</span>
                    <span className="text-white font-mono">{Math.round(captionYPercent ?? (captionPosition === 'top' ? 15 : captionPosition === 'middle' ? 50 : 78))}%</span>
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    {(['top', 'middle', 'bottom'] as const).map(pos => {
                      const targetPct = pos === 'top' ? 15 : pos === 'middle' ? 50 : 78;
                      const currentPct = captionYPercent ?? (captionPosition === 'top' ? 15 : captionPosition === 'middle' ? 50 : 78);
                      const isActive = captionPosition === pos || Math.abs(currentPct - targetPct) < 4;
                      return (
                        <button
                          key={pos}
                          type="button"
                          onClick={() => {
                            if (onChangeCaptionPosition) onChangeCaptionPosition(pos);
                            if (onChangeCaptionYPercent) onChangeCaptionYPercent(targetPct);
                          }}
                          className={`py-1.5 rounded-lg border text-center text-xs font-bold capitalize transition-all ${
                            isActive
                              ? 'bg-primary/20 border-primary/50 text-white shadow-sm'
                              : 'bg-[#111827] border-[#1f2937] text-slate-300 hover:border-slate-500'
                          }`}
                        >
                          {pos}
                        </button>
                      );
                    })}
                  </div>
                  <div className="pt-1">
                    <Slider
                      min={10}
                      max={88}
                      step={1}
                      aria-label="Caption vertical position percentage"
                      value={[captionYPercent ?? (captionPosition === 'top' ? 15 : captionPosition === 'middle' ? 50 : 78)]}
                      onValueChange={(vals) => {
                        if (onChangeCaptionYPercent) onChangeCaptionYPercent(vals[0]);
                      }}
                      className="accent-primary"
                    />
                  </div>
                </div>

                {/* Caption Font Size */}
                <div className="space-y-2 pt-2 border-t border-white/5">
                  <div className="flex justify-between text-[10px] text-slate-300 font-bold">
                    <span>Text Size</span>
                    <span className="text-white font-mono">{captionFontSize}px</span>
                  </div>
                  <Slider
                    min={18}
                    max={44}
                    step={2}
                    aria-label="Caption font size in pixels"
                    value={[captionFontSize]}
                    onValueChange={(vals) => onChangeCaptionFontSize && onChangeCaptionFontSize(vals[0])}
                    className="accent-primary"
                  />
                </div>

                {/* Highlight Accent Color */}
                <div className="space-y-2 pt-2 border-t border-white/5">
                  <div className="flex justify-between text-[10px] text-slate-300 font-bold">
                    <span>Highlight Color</span>
                    {captionColor && (
                      <button
                        type="button"
                        onClick={() => onChangeCaptionColor && onChangeCaptionColor('')}
                        className="text-[9px] text-primary hover:underline"
                      >
                        Default
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    {ACCENT_COLORS.map(c => (
                      <button
                        key={c.value}
                        type="button"
                        onClick={() => onChangeCaptionColor && onChangeCaptionColor(c.value)}
                        aria-label={`Highlight color ${c.label}`}
                        title={c.label}
                        className={`w-7 h-7 rounded-full ${c.bg} transition-all border-2 ${
                          captionColor === c.value
                            ? 'border-white scale-110 shadow-lg'
                            : 'border-transparent hover:scale-105 opacity-80 hover:opacity-100'
                        }`}
                      />
                    ))}
                  </div>
                </div>
              </>
            ) : (
              <div className="p-4 rounded-2xl bg-[#111827]/40 border border-white/5 text-center space-y-2">
                <p className="text-xs font-medium text-slate-300">Captions are currently turned off.</p>
                <p className="text-[11px] text-slate-400">Your video will play clean and export without any text or burned subtitles.</p>
                <button
                  type="button"
                  onClick={() => onToggleCaptions(true)}
                  className="mt-2 text-xs font-bold text-primary hover:underline"
                >
                  + Add Captions Back
                </button>
              </div>
            )}
          </div>
        )}

        {activeTab === 'crop' && (
          <div className="space-y-6">
            {/* Framing Mode Presets */}
            <div className="space-y-3">
              <div className="text-[9px] text-slate-400 font-black uppercase tracking-[0.2em] flex items-center gap-2">
                <Layers size={11} aria-hidden="true" />
                Framing Mode
              </div>
              <div className="space-y-2">
                {FRAMING_PRESETS.map(preset => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => preset.available !== false && onChangeFramingMode(preset.id)}
                    disabled={preset.available === false}
                    className={`w-full p-3.5 rounded-xl border text-left transition-all flex items-start gap-3 ${
                      framingMode === preset.id
                        ? `${preset.accentBg} shadow-md`
                        : preset.available === false
                          ? 'bg-[#111827]/60 border-[#1f2937] opacity-60 cursor-not-allowed'
                          : 'bg-[#111827] border-[#1f2937] hover:border-slate-500'
                    }`}
                  >
                    <span className="text-xl mt-0.5 shrink-0" aria-hidden="true">{preset.preview}</span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className={`text-xs font-black ${
                          framingMode === preset.id ? preset.accent : 'text-white'
                        }`}>{preset.name}</span>
                        <span className={`text-[8px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded-full border ${
                          framingMode === preset.id
                            ? `${preset.accentBg} ${preset.accent}`
                            : 'bg-white/5 border-white/10 text-slate-300'
                        }`}>{preset.tag}</span>
                        {framingMode === preset.id && (
                          <span className="ml-auto text-[9px] font-black text-emerald-400">✓ ACTIVE</span>
                        )}
                        {preset.available === false && (
                          <span className="ml-auto text-[8px] font-black uppercase tracking-wider text-slate-500">Coming soon</span>
                        )}
                      </div>
                      <p className="text-[9px] text-slate-300 mt-1 leading-relaxed">{preset.desc}</p>
                    </div>
                  </button>
                ))}
              </div>
            </div>

            {/* Fine-tune offset — only shown for smart_crop on vertical (hidden for 1920-1080 landscape) */}
            {framingMode === 'smart_crop' && aspectRatio !== '1920-1080' && (
              <div className="space-y-4">
                <div className="text-[9px] text-slate-400 font-black uppercase tracking-[0.2em] flex items-center justify-between">
                  <span className="flex items-center gap-2">
                    <Sliders size={11} aria-hidden="true" />
                    Fine-tune Offset
                  </span>
                  {cropOffset !== 0 && (
                    <button type="button" onClick={() => onChangeCropOffset(0)} className="text-[9px] text-primary font-bold flex items-center gap-0.5">
                      <RotateCcw size={8} aria-hidden="true" /> Reset
                    </button>
                  )}
                </div>
                <div className="p-4 rounded-xl bg-[#111827] border border-[#1f2937] space-y-3">
                  <div className="flex justify-between text-[10px] text-slate-300 font-bold">
                    <span>← Left</span>
                    <span className="text-white font-mono">{cropOffset > 0 ? `+${cropOffset}` : cropOffset}%</span>
                    <span>Right →</span>
                  </div>
                  <Slider
                    min={-50}
                    max={50}
                    step={1}
                    aria-label="Horizontal crop offset percentage"
                    value={[cropOffset]}
                    onValueChange={(vals) => onChangeCropOffset(vals[0])}
                    className="accent-primary"
                  />
                  <p className="text-[9px] text-slate-400 leading-relaxed text-center">
                    Nudge the crop window left or right to re-center the speaker.
                  </p>
                </div>
              </div>
            )}

            {/* Framing mode hint cards */}
            {aspectRatio === '1920-1080' && (
              <div className="p-3 rounded-xl bg-blue-500/10 border border-blue-500/20 text-[9px] text-blue-300 leading-relaxed space-y-1">
                <p className="font-black text-[10px] text-blue-200">🖥️ 1920-1080 Uncropped Landscape</p>
                <p>Preserves full horizontal camera frame without cropping, zooming, or face-centering offsets.</p>
              </div>
            )}
            {framingMode === 'fit_letterbox' && (
              <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/20 text-[9px] text-amber-300 leading-relaxed space-y-1">
                <p className="font-black text-[10px] text-amber-200">📱 Letterbox / Fit with Bottom Subtitles</p>
                <p>Centers your entire uncropped 16:9 video inside a 1080-1920 canvas with clean black bars. Subtitles are placed in the bottom bar with no top headline clutter, matching the reference format.</p>
              </div>
            )}
            {framingMode === 'fit_headline' && (
              <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-[9px] text-emerald-300 leading-relaxed space-y-1">
                <p className="font-black text-[10px] text-emerald-200">📱 1080-1920 Fit + Headline Card (PeakCut)</p>
                <p>Centers your entire uncropped video inside a 1080-1920 canvas with zero side cropping. Adds a high-impact hook headline at the top and karaoke subtitles at the bottom.</p>
              </div>
            )}
            {framingMode === 'split_stack' && (
              <div className="p-3 rounded-xl bg-violet-500/10 border border-violet-500/20 text-[9px] text-violet-300 leading-relaxed space-y-1">
                <p className="font-black text-[10px] text-violet-200">🎮 Split Stack Layout</p>
                <p>Your facecam appears in the top 30% of the frame. Gameplay / screen content fills the remaining 70%. Perfect for gaming or reaction clips.</p>
              </div>
            )}
            {framingMode === 'ambient_blur' && (
              <div className="p-3 rounded-xl bg-sky-500/10 border border-sky-500/20 text-[9px] text-sky-300 leading-relaxed space-y-1">
                <p className="font-black text-[10px] text-sky-200">🌫️ Ambient Blur Layout</p>
                <p>A heavily blurred version of your video fills the entire canvas. Your original video is layered centered and crisp on top — no black bars, ever.</p>
              </div>
            )}
            {framingMode === 'face_focus' && (
              <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/20 text-[9px] text-amber-300 leading-relaxed space-y-1">
                <p className="font-black text-[10px] text-amber-200">🔍 Face Focus Layout</p>
                <p>Zooms tightly to the speaker\'s upper-body frame (1.35× scale). Best for podcast cuts, sports reaction, or mystery content where expression matters most.</p>
              </div>
            )}

            {/* Thumbnail selector */}
            <div className="space-y-4">
              <div className="text-[9px] text-slate-400 font-black uppercase tracking-[0.2em] flex items-center gap-2">
                <Image size={11} aria-hidden="true" />
                Thumbnail Studio
              </div>

              <div className="p-4 rounded-xl bg-[#111827] border border-[#1f2937] space-y-3">
                <Button
                  onClick={onSelectThumbnailTime}
                  variant="outline"
                  className="w-full border-white/10 text-white bg-white/5 hover:bg-white/10 text-xs font-bold"
                >
                  Capture Current Frame
                </Button>
                {thumbnailTime !== null && (
                  <div className="text-[9px] text-emerald-400 font-bold text-center">
                    ✓ Frame captured at {thumbnailTime.toFixed(2)}s
                  </div>
                )}

                <div className="space-y-2">
                  <label className="text-[9px] text-slate-300 font-bold uppercase tracking-wider block">Cover Text Overlay</label>
                  <input
                    type="text"
                    placeholder="Enter thumbnail hook text..."
                    aria-label="Thumbnail hook text"
                    value={thumbnailTitle}
                    onChange={(e) => onChangeThumbnailTitle(e.target.value)}
                    className="w-full h-9 px-3 rounded-lg bg-white/5 border border-white/10 text-xs text-white placeholder:text-slate-400 focus:outline-none focus:border-primary/50"
                  />
                </div>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'publish' && (
          <div className="space-y-6">
            {/* Readiness Checklist */}
            <div className="space-y-3">
              <div className="text-[9px] text-slate-400 font-black uppercase tracking-[0.2em] flex items-center justify-between">
                <span>Export readiness</span>
                <span className="text-xs font-bold text-emerald-400">{readinessScore}%</span>
              </div>

              <div className="p-4 rounded-xl bg-[#111827] border border-[#1f2937] space-y-2.5">
                <div className="h-1.5 w-full rounded-full bg-white/5 overflow-hidden">
                  <div
                    className="h-full rounded-full bg-emerald-500 transition-all duration-300"
                    style={{ width: `${readinessScore}%` }}
                  />
                </div>

                <div className="space-y-2 pt-2">
                  <div className="flex items-center gap-2 text-xs">
                    <FileCheck size={14} className={clipMeta?.title ? "text-emerald-400" : "text-slate-500"} aria-hidden="true" />
                    <span className={clipMeta?.title ? "text-white" : "text-slate-400"}>Context Title Set</span>
                  </div>
                  <div className="flex items-center gap-2 text-xs">
                    <FileCheck size={14} className={captionsEnabled ? "text-emerald-400" : "text-slate-500"} aria-hidden="true" />
                    <span className={captionsEnabled ? "text-white" : "text-slate-400"}>Subtitles Styled & Active</span>
                  </div>
                  <div className="flex items-center gap-2 text-xs">
                    <FileCheck size={14} className={thumbnailTime !== null ? "text-emerald-400" : "text-slate-500"} aria-hidden="true" />
                    <span className={thumbnailTime !== null ? "text-white" : "text-slate-400"}>Thumbnail Frame Selected</span>
                  </div>
                  <div className="flex items-center gap-2 text-xs">
                    <FileCheck size={14} className={thumbnailTitle ? "text-emerald-400" : "text-slate-500"} aria-hidden="true" />
                    <span className={thumbnailTitle ? "text-white" : "text-slate-400"}>Hook Text Overlay Set</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Social Overlays preview selector */}
            <div className="space-y-3">
              <div className="text-[9px] text-slate-400 font-black uppercase tracking-[0.2em] flex items-center gap-2">
                <Eye size={11} aria-hidden="true" />
                Device Simulation Mode
              </div>

              <div className="grid grid-cols-3 gap-2">
                {(['tiktok', 'youtube', 'instagram'] as const).map(mode => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => onChangeSocialPreviewMode(mode)}
                    className={`flex flex-col items-center gap-1 py-2 rounded-xl border text-center transition-all ${
                      socialPreviewMode === mode
                        ? 'bg-primary/10 border-primary/50 text-primary'
                        : 'bg-[#111827] border-[#1f2937] text-slate-300 hover:border-slate-500'
                    }`}
                  >
                    <Smartphone size={14} aria-hidden="true" />
                    <span className="text-[9px] font-bold capitalize">{mode}</span>
                  </button>
                ))}
              </div>
            </div>

            {/* 1-Click Social Metadata Copy Buttons */}
            <div className="space-y-3 pt-2">
              <div className="text-[9px] text-slate-400 font-black uppercase tracking-[0.2em] flex items-center justify-between">
                <span className="flex items-center gap-1.5">
                  <Share2 size={11} aria-hidden="true" />
                  1-Click Social Metadata Copy
                </span>
                <span className="text-[9px] font-bold text-primary">Copy-ready</span>
              </div>

              <div className="space-y-2">
                {/* TikTok Button */}
                <button
                  type="button"
                  onClick={() => handleCopyPlatform('tiktok')}
                  disabled={copyingPlatform === 'tiktok'}
                  className="w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl bg-[#111827] hover:bg-[#1a2438] border border-[#1f2937] hover:border-primary/40 text-left transition-all group"
                  aria-label="Copy TikTok caption and hashtags"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="text-base">🎵</span>
                    <div className="truncate">
                      <span className="text-xs font-bold text-white block truncate">TikTok Metadata</span>
                      <span className="text-[9px] text-slate-400 block truncate">Punchy hook + viral tags</span>
                    </div>
                  </div>

                  <span className={`px-2 py-1 rounded-lg text-[10px] font-bold flex items-center gap-1 transition-all shrink-0 ${
                    copiedPlatform === 'tiktok'
                      ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/40'
                      : 'bg-white/5 text-slate-300 group-hover:bg-primary/20 group-hover:text-primary'
                  }`}>
                    {copiedPlatform === 'tiktok' ? (
                      <>
                        <Check size={12} /> Copied!
                      </>
                    ) : copyingPlatform === 'tiktok' ? (
                      <Loader2 size={12} className="animate-spin text-primary" />
                    ) : (
                      <>
                        <Copy size={12} /> Copy
                      </>
                    )}
                  </span>
                </button>

                {/* YouTube Shorts Button */}
                <button
                  type="button"
                  onClick={() => handleCopyPlatform('youtubeShorts')}
                  disabled={copyingPlatform === 'youtubeShorts'}
                  className="w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl bg-[#111827] hover:bg-[#1a2438] border border-[#1f2937] hover:border-red-500/40 text-left transition-all group"
                  aria-label="Copy YouTube Shorts caption and hashtags"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="text-base">▶️</span>
                    <div className="truncate">
                      <span className="text-xs font-bold text-white block truncate">YouTube Shorts Metadata</span>
                      <span className="text-[9px] text-slate-400 block truncate">SEO headline + description</span>
                    </div>
                  </div>

                  <span className={`px-2 py-1 rounded-lg text-[10px] font-bold flex items-center gap-1 transition-all shrink-0 ${
                    copiedPlatform === 'youtubeShorts'
                      ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/40'
                      : 'bg-white/5 text-slate-300 group-hover:bg-red-500/20 group-hover:text-red-400'
                  }`}>
                    {copiedPlatform === 'youtubeShorts' ? (
                      <>
                        <Check size={12} /> Copied!
                      </>
                    ) : copyingPlatform === 'youtubeShorts' ? (
                      <Loader2 size={12} className="animate-spin text-red-400" />
                    ) : (
                      <>
                        <Copy size={12} /> Copy
                      </>
                    )}
                  </span>
                </button>

                {/* Instagram Reels Button */}
                <button
                  type="button"
                  onClick={() => handleCopyPlatform('instagramReels')}
                  disabled={copyingPlatform === 'instagramReels'}
                  className="w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl bg-[#111827] hover:bg-[#1a2438] border border-[#1f2937] hover:border-pink-500/40 text-left transition-all group"
                  aria-label="Copy Instagram Reels caption and hashtags"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="text-base">📸</span>
                    <div className="truncate">
                      <span className="text-xs font-bold text-white block truncate">Instagram Reels Metadata</span>
                      <span className="text-[9px] text-slate-400 block truncate">CTA + targeted hashtag cloud</span>
                    </div>
                  </div>

                  <span className={`px-2 py-1 rounded-lg text-[10px] font-bold flex items-center gap-1 transition-all shrink-0 ${
                    copiedPlatform === 'instagramReels'
                      ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/40'
                      : 'bg-white/5 text-slate-300 group-hover:bg-pink-500/20 group-hover:text-pink-400'
                  }`}>
                    {copiedPlatform === 'instagramReels' ? (
                      <>
                        <Check size={12} /> Copied!
                      </>
                    ) : copyingPlatform === 'instagramReels' ? (
                      <Loader2 size={12} className="animate-spin text-pink-400" />
                    ) : (
                      <>
                        <Copy size={12} /> Copy
                      </>
                    )}
                  </span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Export Footer */}
      <div className="px-6 py-5 border-t border-[#1a2235] space-y-3 bg-[#0d1425]/80 shrink-0">
        <Button
          onClick={handleExport}
          disabled={isExporting}
          className="w-full h-12 rounded-2xl bg-primary hover:bg-primary/90 text-neutral-950 flex items-center justify-center gap-3 font-black text-[10px] tracking-widest uppercase shadow-lg shadow-primary/20 transition-all active:scale-95"
        >
          {isExporting ? <Loader2 size={16} className="animate-spin text-neutral-950" aria-hidden="true" /> : <Download size={16} className="text-neutral-950" aria-hidden="true" />}
          {isExporting ? 'Preparing Download...' : `Export ${aspectRatio} · ${quality === 'high' ? '1080p' : '720p'}`}
        </Button>
        {clipId && (
          <div className="grid grid-cols-4 gap-1.5">
            {(['srt', 'vtt', 'xml'] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                onClick={() => void handleDownloadAsset(kind)}
                disabled={exportPackBusy !== null}
                className="h-8 rounded-xl border border-[#1f2937] bg-[#111827] hover:border-primary/40 hover:text-white text-[9px] font-black uppercase tracking-wider text-slate-300 transition-all disabled:opacity-50"
              >
                {exportPackBusy === kind ? '...' : kind === 'xml' ? 'FCPXML' : kind.toUpperCase()}
              </button>
            ))}
            <button
              type="button"
              onClick={() => void handleCopyHookPack()}
              className="h-8 rounded-xl border border-[#1f2937] bg-[#111827] hover:border-primary/40 hover:text-white text-[9px] font-black uppercase tracking-wider text-slate-300 transition-all flex items-center justify-center gap-1"
            >
              {copiedHookPack ? <Check size={10} className="text-emerald-400" /> : <Copy size={10} />}
              {copiedHookPack ? 'Copied' : 'Hook'}
            </button>
          </div>
        )}
        {isExporting && (
          <p className="text-[10px] text-center text-primary/80 animate-pulse font-semibold">
            Rendering cuts & subtitles — download will start automatically...
          </p>
        )}
        {onRerender && clipId && (
          <Button
            variant="outline"
            onClick={() => onRerender({ aspectRatio, quality, format: 'mp4', framingMode, cropOffset })}
            disabled={isRerendering || isExporting}
            className="w-full h-10 rounded-2xl border-emerald-500/30 text-emerald-300 hover:text-white hover:bg-emerald-500/10 flex items-center justify-center gap-2 font-black text-[9px] tracking-widest uppercase transition-all"
          >
            {isRerendering ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Zap size={14} aria-hidden="true" />}
            {isRerendering ? 'Queueing Fast Re-Render...' : 'Fast Re-Render to Gallery (Cached)'}
          </Button>
        )}
        <Button
          variant="outline"
          disabled
          className="w-full h-10 rounded-2xl border-[#1a2235] text-slate-300 hover:text-white hover:bg-white/5 hover:border-white/10 flex items-center justify-center gap-2 font-black text-[9px] tracking-widest uppercase transition-all"
        >
          <Share2 size={14} aria-hidden="true" />
          Publishing integration coming soon
        </Button>
      </div>
    </aside>
  );
};
