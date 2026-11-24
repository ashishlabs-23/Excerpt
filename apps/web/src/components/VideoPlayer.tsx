'use client';
import React, { useRef, useState, useEffect, useCallback } from 'react';
import { Play, Pause, SkipBack, SkipForward, Maximize2, Volume2, VolumeX, Volume1, Heart, MessageCircle, Share2, Music, Bookmark, MoveVertical } from 'lucide-react';
import { AudioWaveformTimeline } from './AudioWaveformTimeline';

interface VideoPlayerProps {
  src: string;
  title: string;
  startTime: number;
  endTime: number;
  onTimeUpdate?: (time: number) => void;
  onLoadedMetadata?: (duration: number) => void;
  manualSeekTime?: number | null;
  showCaptions?: boolean;
  faceCentering?: boolean;
  words?: Array<{ word: string; start: number; end: number }>;
  excludedWordIndices?: Set<number>;
  onToggleExcludeWord?: (index: number) => void;
  onSetExcludedWords?: (indices: Set<number>) => void;
  captionStyle?: string;
  captionFontSize?: number;
  captionPosition?: 'bottom' | 'middle' | 'top';
  captionYPercent?: number;
  onChangeCaptionYPercent?: (yPercent: number) => void;
  onCaptionPositionCommit?: (yPercent: number) => void;
  captionColor?: string;
  cropOffset?: number;
  socialPreviewMode?: 'tiktok' | 'youtube' | 'instagram' | 'none';
  aspectRatio?: '1080-1920' | '1920-1080';
  framingMode?: string;
  headlineText?: string;
}

const PLAYBACK_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];

const EMOJI_MAP: Record<string, string> = {
  fire: '🔥',
  great: '🙌',
  good: '👍',
  best: '🏆',
  game: '🎮',
  show: '📺',
  moment: '⏰',
  viral: '⚡',
  love: '❤️',
  cool: '😎',
  mind: '🧠',
  money: '💰',
  work: '💼',
  life: '🌱',
  power: '🔋',
  win: '🎯',
  secret: '🤫',
  crazy: '🤯',
  stop: '🛑',
  fast: '🚀',
};

const getEmojiForWord = (word: string): string => {
  const clean = word.toLowerCase().replace(/[.,\/#!$%\^&\*;:{}=\-_`~()?]/g, '');
  return EMOJI_MAP[clean] || '';
};

export const VideoPlayer: React.FC<VideoPlayerProps> = ({
  src,
  title,
  startTime,
  endTime,
  onTimeUpdate,
  onLoadedMetadata,
  manualSeekTime,
  showCaptions = true,
  faceCentering = true,
  words = [],
  excludedWordIndices,
  onToggleExcludeWord,
  onSetExcludedWords,
  captionStyle = 'Submagic',
  captionFontSize = 28,
  captionPosition = 'bottom',
  captionYPercent,
  onChangeCaptionYPercent,
  onCaptionPositionCommit,
  captionColor,
  cropOffset = 0,
  socialPreviewMode = 'none',
  aspectRatio = '1080-1920',
  framingMode,
  headlineText,
}) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const progressRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentSrc, setCurrentSrc] = useState(src);
  const [currentTime, setCurrentTime] = useState(0);

  // Caption dragging & positioning states
  const [isDraggingCaption, setIsDraggingCaption] = useState(false);
  const [isHoveringCaption, setIsHoveringCaption] = useState(false);
  const [isSnappedCenter, setIsSnappedCenter] = useState(false);

  useEffect(() => {
    setCurrentSrc(src);
  }, [src]);

  const handleVideoError = () => {
    if (currentSrc && currentSrc.includes('captions=0')) {
      console.warn('[VideoPlayer]: Clean stream encountered error, falling back to base clip stream');
      const fallback = currentSrc.replace(/([?&])captions=0(&|$)/, (_, p1, p2) => (p1 === '?' && p2 ? '?' : ''));
      setCurrentSrc(fallback);
    }
  };
  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [showVolumeSlider, setShowVolumeSlider] = useState(false);
  const [speedIdx, setSpeedIdx] = useState(2); // default 1x
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showControls, setShowControls] = useState(true);
  const hideControlsTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isDraggingProgress = useRef(false);

  const clipDuration = endTime - startTime;
  const progress = clipDuration > 0 ? Math.max(0, Math.min(1, (currentTime - startTime) / clipDuration)) : 0;

  // -- Exclusions / skipped intervals logic --
  const [internalExcluded, setInternalExcluded] = useState<Set<number>>(new Set());
  const effectiveExcludedWords = excludedWordIndices !== undefined ? excludedWordIndices : internalExcluded;

  const handleToggleExcludeWord = useCallback((idx: number) => {
    if (onToggleExcludeWord) {
      onToggleExcludeWord(idx);
    } else {
      setInternalExcluded(prev => {
        const next = new Set(prev);
        if (next.has(idx)) next.delete(idx);
        else next.add(idx);
        return next;
      });
    }
  }, [onToggleExcludeWord]);

  const handleSetExcludedWords = useCallback((next: Set<number>) => {
    if (onSetExcludedWords) {
      onSetExcludedWords(next);
    } else {
      setInternalExcluded(next);
    }
  }, [onSetExcludedWords]);

  const excludedIntervals = React.useMemo(() => {
    if (!words || words.length === 0 || effectiveExcludedWords.size === 0) return [];
    const intervals: Array<{ start: number; end: number }> = [];
    let start: number | null = null;
    let end: number | null = null;

    for (let i = 0; i < words.length; i++) {
      if (effectiveExcludedWords.has(i)) {
        if (start === null) {
          start = words[i].start;
        }
        end = words[i].end;
      } else {
        if (start !== null && end !== null) {
          intervals.push({ start, end });
          start = null;
          end = null;
        }
      }
    }
    if (start !== null && end !== null) {
      intervals.push({ start, end });
    }
    return intervals;
  }, [words, effectiveExcludedWords]);

  // -- Caption logic matching pipeline kinetic caption generator --
  const phrases = React.useMemo(() => {
    const activeWords = words.filter((_, idx) => !effectiveExcludedWords.has(idx));
    if (activeWords.length === 0) return [];
    const result: Array<{ words: typeof activeWords; start: number; end: number }> = [];
    let group: typeof activeWords = [];
    for (let i = 0; i < activeWords.length; i++) {
      const w = activeWords[i];
      group.push(w);
      const hasPunct = /[.,\/#!$%\^&\*;:{}=\-_`~()?]/g.test(w.word);
      const nextW = activeWords[i + 1];
      const isGap = nextW ? nextW.start - w.end > 0.35 : false;

      const currentChars = group.reduce((acc, item) => acc + item.word.length, 0);
      const nextWordChars = nextW ? nextW.word.length : 0;

      const isFull = group.length >= 2
        || currentChars >= 10
        || (currentChars + nextWordChars > 12);

      if (isGap || isFull || hasPunct || !nextW) {
        result.push({ words: group, start: group[0].start, end: group[group.length - 1].end });
        group = [];
      }
    }
    return result;
  }, [words, excludedWordIndices]);

  const activePhrase = React.useMemo(() => {
    return phrases.find(p => currentTime >= p.start && currentTime <= p.end);
  }, [phrases, currentTime]);

  const activeWord = React.useMemo(() => {
    if (!activePhrase) return null;
    const found = activePhrase.words.find((w, idx) => {
      const nextW = activePhrase.words[idx + 1];
      const wordEnd = nextW ? nextW.start : activePhrase.end;
      return currentTime >= w.start && currentTime < wordEnd;
    });
    if (found) return found;
    if (currentTime < activePhrase.words[0].start) return activePhrase.words[0];
    return activePhrase.words[activePhrase.words.length - 1];
  }, [activePhrase, currentTime]);

  // -- Time event listeners --
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const onTimeUpdateHandler = () => {
      const time = video.currentTime;
      setCurrentTime(time);

      const activeExclude = excludedIntervals.find(interval => time >= interval.start && time < interval.end);
      if (activeExclude) {
        const wasMuted = video.muted;
        video.muted = true;
        video.currentTime = activeExclude.end;
        setTimeout(() => {
          if (videoRef.current) videoRef.current.muted = wasMuted;
        }, 35);
        return;
      }

      if (time >= endTime) {
        video.currentTime = startTime;
        video.pause();
        setIsPlaying(false);
      }
    };
    const onMeta = () => {
      setCurrentTime(video.currentTime);
      if (onLoadedMetadata) onLoadedMetadata(video.duration);
      video.currentTime = startTime;
    };
    const onPlay = () => setIsPlaying(true);
    const onPause = () => setIsPlaying(false);
    const onFullscreenChange = () => setIsFullscreen(!!document.fullscreenElement);

    video.addEventListener('timeupdate', onTimeUpdateHandler);
    video.addEventListener('seeked', onTimeUpdateHandler);
    video.addEventListener('loadedmetadata', onMeta);
    video.addEventListener('play', onPlay);
    video.addEventListener('pause', onPause);
    document.addEventListener('fullscreenchange', onFullscreenChange);

    return () => {
      video.removeEventListener('timeupdate', onTimeUpdateHandler);
      video.removeEventListener('seeked', onTimeUpdateHandler);
      video.removeEventListener('loadedmetadata', onMeta);
      video.removeEventListener('play', onPlay);
      video.removeEventListener('pause', onPause);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
    };
  }, [startTime, endTime, onLoadedMetadata, excludedIntervals]);

  // High-precision (60fps) caption sync & jump-cutting monitor
  useEffect(() => {
    if (!isPlaying) return;
    let animId: number;

    const checkJumpCut = () => {
      const video = videoRef.current;
      if (video && !video.paused) {
        const time = video.currentTime;
        setCurrentTime(time);

        // Check if current time falls within any excluded interval
        const activeExclude = excludedIntervals.find(interval => time >= interval.start && time < interval.end);
        if (activeExclude) {
          const wasMuted = video.muted;
          video.muted = true;
          video.currentTime = activeExclude.end + 0.005;
          setTimeout(() => {
            if (videoRef.current) videoRef.current.muted = wasMuted;
          }, 35);
        } else if (time >= endTime) {
          video.currentTime = startTime;
          video.pause();
          setIsPlaying(false);
          return;
        }
      }
      animId = requestAnimationFrame(checkJumpCut);
    };

    animId = requestAnimationFrame(checkJumpCut);
    return () => cancelAnimationFrame(animId);
  }, [isPlaying, startTime, endTime, excludedIntervals]);

  // Propagate time to parent
  useEffect(() => {
    if (onTimeUpdate) onTimeUpdate(currentTime);
  }, [currentTime, onTimeUpdate]);

  // External seek
  useEffect(() => {
    if (manualSeekTime !== null && manualSeekTime !== undefined && videoRef.current) {
      videoRef.current.currentTime = manualSeekTime;
    }
  }, [manualSeekTime]);

  const togglePlay = useCallback(() => {
    if (!videoRef.current) return;
    if (videoRef.current.paused) {
      videoRef.current.play().catch(() => {});
    } else {
      videoRef.current.pause();
    }
  }, []);

  // Keyboard shortcuts
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
      if (e.code === 'ArrowRight') { e.preventDefault(); seek(Math.min(endTime, (videoRef.current?.currentTime || startTime) + 5)); }
      if (e.code === 'ArrowLeft') { e.preventDefault(); seek(Math.max(startTime, (videoRef.current?.currentTime || startTime) - 5)); }
      if (e.code === 'KeyM') { toggleMute(); }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [startTime, endTime, togglePlay]);

  const seek = (time: number) => {
    if (videoRef.current) videoRef.current.currentTime = time;
  };

  const toggleMute = () => {
    if (!videoRef.current) return;
    const next = !isMuted;
    setIsMuted(next);
    videoRef.current.muted = next;
  };

  const changeVolume = (v: number) => {
    setVolume(v);
    if (videoRef.current) {
      videoRef.current.volume = v;
      if (v === 0) setIsMuted(true);
      else if (isMuted) {
        setIsMuted(false);
        videoRef.current.muted = false;
      }
    }
  };

  const cycleSpeed = () => {
    const next = (speedIdx + 1) % PLAYBACK_SPEEDS.length;
    setSpeedIdx(next);
    if (videoRef.current) videoRef.current.playbackRate = PLAYBACK_SPEEDS[next];
  };

  const toggleFullscreen = () => {
    if (!containerRef.current) return;
    if (!document.fullscreenElement) {
      containerRef.current.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
  };

  const handleProgressInteraction = useCallback((clientX: number) => {
    if (!progressRef.current) return;
    const rect = progressRef.current.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    seek(startTime + pct * clipDuration);
  }, [startTime, clipDuration]);

  const onProgressMouseDown = (e: React.MouseEvent) => {
    isDraggingProgress.current = true;
    handleProgressInteraction(e.clientX);
    const onMove = (ev: MouseEvent) => { if (isDraggingProgress.current) handleProgressInteraction(ev.clientX); };
    const onUp = () => { isDraggingProgress.current = false; window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp); };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const resetHideTimer = () => {
    setShowControls(true);
    if (hideControlsTimer.current) clearTimeout(hideControlsTimer.current);
    hideControlsTimer.current = setTimeout(() => { if (isPlaying) setShowControls(false); }, 3000);
  };

  const formatTime = (t: number) => {
    const s = Math.max(0, t);
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  };

  const getWordStyle = (isActive: boolean): React.CSSProperties => {
    const styleKey = (captionStyle || 'Submagic').toLowerCase();

    // Base properties strictly matching pipeline ASS styles (Arial Black, heavy stroke, punchy scale)
    const base: React.CSSProperties = {
      fontFamily: '"Arial Black", Impact, sans-serif',
      fontWeight: 900,
      textTransform: 'uppercase',
      display: 'inline-block',
      WebkitTextStroke: styleKey === 'minimal' ? 'none' : '2.5px black',
      paintOrder: 'stroke fill',
      textShadow: styleKey === 'minimal'
        ? '0 2px 8px rgba(0,0,0,0.8)'
        : '0 4px 14px rgba(0,0,0,0.9), 2px 2px 0 #000, -2px -2px 0 #000, 2px -2px 0 #000, -2px 2px 0 #000',
      transition: 'transform 100ms cubic-bezier(0.34, 1.56, 0.64, 1), color 100ms ease-out',
    };

    if (captionFontSize) {
      base.fontSize = `${captionFontSize}px`;
    }

    let styleObj: React.CSSProperties;
    switch (styleKey) {
      case 'tiktok':
        styleObj = {
          ...base,
          color: isActive ? (captionColor || '#facc15') : '#ffffff',
          transform: isActive ? 'scale(1.08)' : 'scale(1)',
        };
        break;
      case 'hormozi':
        styleObj = {
          ...base,
          fontStyle: 'italic',
          color: isActive ? (captionColor || '#eab308') : '#ffffff',
          transform: isActive ? 'scale(1.08) rotate(-2.5deg)' : 'rotate(-2.5deg)',
        };
        break;
      case 'mrbeast':
        styleObj = {
          ...base,
          color: isActive ? (captionColor || '#22c55e') : '#ffffff',
          transform: isActive ? 'scale(1.08)' : 'scale(1)',
        };
        break;
      case 'neon':
        styleObj = {
          ...base,
          color: isActive ? (captionColor || '#00ffff') : '#ffffff',
          textShadow: isActive
            ? '0 0 12px rgba(0,255,255,0.8), 0 4px 14px rgba(0,0,0,0.9), 2px 2px 0 #000, -2px -2px 0 #000'
            : base.textShadow,
          transform: isActive ? 'scale(1.08)' : 'scale(1)',
        };
        break;
      case 'minimal':
        styleObj = {
          ...base,
          fontWeight: 700,
          color: isActive ? (captionColor || '#ffffff') : 'rgba(255,255,255,0.45)',
          transform: 'none',
        };
        break;
      case 'submagic':
      default:
        styleObj = {
          ...base,
          color: isActive ? (captionColor || '#ec4899') : '#ffffff',
          transform: isActive ? 'scale(1.08)' : 'scale(1)',
        };
        break;
    }
    return styleObj;
  };

  const VolumeIcon = isMuted || volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2;

  const isLandscape = aspectRatio === '1920-1080';
  const aspectClass = isLandscape
    ? 'aspect-video max-w-[800px] rounded-3xl'
    : 'aspect-[9/16] max-w-[390px] rounded-[2.5rem]';

  const effectiveYPercent = React.useMemo(() => {
    if (typeof captionYPercent === 'number' && !isNaN(captionYPercent)) {
      return captionYPercent;
    }
    if (captionPosition === 'top') return 15;
    if (captionPosition === 'middle') return 50;
    if (framingMode === 'fit_headline' || framingMode === 'fit_letterbox') return 82;
    if (isLandscape) return 86;
    return 78;
  }, [captionYPercent, captionPosition, aspectRatio, framingMode, isLandscape]);

  const handleCaptionPointerDown = useCallback((e: React.PointerEvent) => {
    e.stopPropagation();
    e.preventDefault();
    setIsDraggingCaption(true);

    const startY = e.clientY;
    const initialPercent = effectiveYPercent;
    let lastPercent = initialPercent;

    const onPointerMove = (ev: PointerEvent) => {
      if (!containerRef.current) return;
      const containerHeight = containerRef.current.clientHeight;
      if (containerHeight <= 0) return;

      const deltaY = ev.clientY - startY;
      const deltaPercent = (deltaY / containerHeight) * 100;
      let rawPercent = initialPercent + deltaPercent;

      // Magnetic snapping to safe lines
      let snapped = false;
      if (Math.abs(rawPercent - 50) < 2.5) {
        rawPercent = 50;
        snapped = true;
      } else if (Math.abs(rawPercent - 15) < 2.0) {
        rawPercent = 15;
      } else if (Math.abs(rawPercent - 78) < 2.0) {
        rawPercent = 78;
      }
      setIsSnappedCenter(snapped);

      const clamped = Math.max(10, Math.min(88, Math.round(rawPercent * 10) / 10));
      lastPercent = clamped;
      if (onChangeCaptionYPercent) {
        onChangeCaptionYPercent(clamped);
      }
    };

    const onPointerUp = () => {
      setIsDraggingCaption(false);
      setIsSnappedCenter(false);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      if (onCaptionPositionCommit) {
        onCaptionPositionCommit(lastPercent);
      }
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
  }, [effectiveYPercent, onChangeCaptionYPercent, onCaptionPositionCommit]);

  return (
    <div
      ref={containerRef}
      className={`relative h-full w-auto ${aspectClass} mx-auto bg-black overflow-hidden border-[10px] border-[#111827] shadow-[0_40px_120px_rgba(0,0,0,0.9)] group select-none transition-all duration-300`}
      onMouseMove={resetHideTimer}
      onMouseLeave={() => { if (isPlaying) setShowControls(false); }}
    >
      {/* Video */}
      <video
        ref={videoRef}
        src={currentSrc}
        onError={handleVideoError}
        className={(isLandscape || framingMode === 'fit_headline' || framingMode === 'fit_letterbox') ? "w-full h-full object-contain" : "w-full h-full object-cover"}
        style={{ objectPosition: (isLandscape || framingMode === 'fit_headline' || framingMode === 'fit_letterbox') ? '50% 50%' : `${50 + cropOffset}% 50%` }}
        playsInline
        onClick={togglePlay}
        aria-label="Video preview player"
      >
        <track kind="captions" src="" label="English Captions" default={showCaptions} />
      </video>

      {/* ── Top Hook Headline Overlay (for fit_headline Meme Card mode) ── */}
      {framingMode === 'fit_headline' && headlineText && (
        <div className="absolute top-[8%] left-0 right-0 px-6 text-center z-10 pointer-events-none">
          <p className="text-white font-black text-sm sm:text-base leading-snug tracking-tight drop-shadow-[0_2px_4px_rgba(0,0,0,0.8)]">
            {headlineText}
          </p>
        </div>
      )}

      {/* ── Center Snapping Guideline ── */}
      {isDraggingCaption && (
        <div className="absolute top-1/2 left-0 right-0 h-px border-t border-dashed border-primary/50 z-20 pointer-events-none flex items-center justify-end px-3">
          <span className={`text-[8px] font-black uppercase tracking-widest px-1.5 py-0.5 rounded transition-colors ${
            isSnappedCenter ? 'bg-primary text-white shadow-lg' : 'bg-black/60 text-white/50'
          }`}>
            Center (50%)
          </span>
        </div>
      )}

      {/* ── Captions Overlay (Interactive & Draggable) ── */}
      {showCaptions && (activePhrase || !isPlaying || isHoveringCaption || isDraggingCaption) && (
        <div
          className={`absolute left-0 right-0 flex justify-center z-20 px-4 transition-[top] duration-75 select-none ${
            isDraggingCaption ? 'cursor-grabbing' : 'cursor-grab'
          }`}
          style={{
            top: `${effectiveYPercent}%`,
            transform: 'translateY(-50%)',
          }}
          onPointerDown={handleCaptionPointerDown}
          onMouseEnter={() => setIsHoveringCaption(true)}
          onMouseLeave={() => setIsHoveringCaption(false)}
        >
          <div
            className={`relative flex flex-wrap justify-center items-center gap-x-2.5 max-w-[88%] text-center px-4 py-2 rounded-2xl transition-all ${
              isDraggingCaption
                ? 'ring-2 ring-primary bg-black/60 shadow-2xl backdrop-blur-sm'
                : isHoveringCaption
                ? 'ring-1 ring-primary/60 border border-dashed border-primary/50 bg-black/30 backdrop-blur-[2px]'
                : ''
            }`}
          >
            {/* Drag Handle & Position Badge */}
            {(isDraggingCaption || isHoveringCaption) && (
              <div className="absolute -top-7 left-1/2 -translate-x-1/2 flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-primary text-white text-[9px] font-black uppercase tracking-wider shadow-lg pointer-events-none whitespace-nowrap">
                <MoveVertical size={11} />
                <span>Position: {Math.round(effectiveYPercent)}%</span>
              </div>
            )}

            {(activePhrase ? activePhrase.words : (phrases[0]?.words || [{ word: 'SAMPLE', start: 0, end: 1 }, { word: 'CAPTION', start: 0, end: 1 }])).map((w, idx) => {
              const isWordActive = activeWord ? w.start === activeWord.start : idx === 0;
              const emoji = getEmojiForWord(w.word);
              const cleanWord = w.word.toUpperCase();
              const formatted = emoji ? `${cleanWord} ${emoji}` : cleanWord;
              return (
                <span
                  key={idx}
                  className="font-black uppercase tracking-tight py-1 drop-shadow-[0_2px_4px_rgba(0,0,0,0.95)]"
                  style={{
                    ...getWordStyle(isWordActive),
                    textShadow: '0 2px 4px rgba(0,0,0,0.95), 0 0 2px #000',
                  }}
                >
                  {formatted}
                </span>
              );
            })}
          </div>
        </div>
      )}

      {/* ── Social Preview Overlays ── */}
      {socialPreviewMode !== 'none' && (
        <div className="absolute inset-0 z-25 pointer-events-none flex flex-col justify-end bg-black/10">
          {/* Safe-Zone Bounding Guide */}
          <div className="absolute inset-x-6 top-16 bottom-24 border-2 border-dashed border-amber-400/35 rounded-xl pointer-events-none flex items-start justify-end p-2">
            <span className="text-[9px] font-mono text-amber-400/80 bg-black/50 px-1.5 py-0.5 rounded">Safe Margin</span>
          </div>

          {/* Top banner info */}
          <div className="absolute top-4 left-4 right-4 flex items-center justify-between text-white text-[10px] font-bold drop-shadow-md">
            <span>Following</span>
            <span className="border-b-2 border-white pb-1">For You</span>
            <span className="opacity-70">Live</span>
          </div>

          {/* Right Action Bar */}
          <div className="absolute right-3 bottom-24 flex flex-col items-center gap-5 text-white">
            <div className="flex flex-col items-center gap-1">
              <div className="w-9 h-9 rounded-full bg-white/20 border border-white/40 flex items-center justify-center text-xs font-black">EX</div>
              <span className="text-[9px] drop-shadow">Follow</span>
            </div>
            <div className="flex flex-col items-center gap-0.5">
              <Heart fill="white" size={24} className="text-white drop-shadow" />
              <span className="text-[9px] font-bold drop-shadow">122K</span>
            </div>
            <div className="flex flex-col items-center gap-0.5">
              <MessageCircle fill="white" size={24} className="text-white drop-shadow" />
              <span className="text-[9px] font-bold drop-shadow">4.8K</span>
            </div>
            <div className="flex flex-col items-center gap-0.5">
              <Bookmark fill="white" size={24} className="text-white drop-shadow" />
              <span className="text-[9px] font-bold drop-shadow">12.5K</span>
            </div>
            <div className="flex flex-col items-center gap-0.5">
              <Share2 fill="white" size={22} className="text-white drop-shadow" />
              <span className="text-[9px] font-bold drop-shadow">Share</span>
            </div>
          </div>

          {/* Bottom Description */}
          <div className="absolute left-4 bottom-8 right-16 text-white text-xs space-y-1.5 drop-shadow">
            <p className="font-bold">@excerpt_app</p>
            <p className="opacity-90 line-clamp-2">{title || 'AI Viral Moment #Shorts'}</p>
            <div className="flex items-center gap-2 text-[10px] opacity-75">
              <Music size={10} className="animate-spin" style={{ animationDuration: '4s' }} />
              <span>Original Sound - excerpt_app</span>
            </div>
          </div>
        </div>
      )}

      {/* ── Face Centering Indicator ── */}
      {faceCentering && socialPreviewMode === 'none' && (
        <>
          <div className="absolute top-5 left-0 right-0 flex justify-center z-30 pointer-events-none">
            <div className="flex items-center gap-2 px-3 py-1 bg-[#064e3b] border border-emerald-500/40 rounded-full backdrop-blur-sm shadow-md">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" aria-hidden="true" />
              <span className="text-[9px] font-black text-emerald-200 uppercase tracking-widest">Face Tracking Active</span>
            </div>
          </div>
          <div className="absolute pointer-events-none z-10" style={{ top: '18%', left: '22%', right: '22%', bottom: '20%', border: '1px solid rgba(16,185,129,0.2)', borderRadius: 4 }}>
            {[['top-0 left-0', '-top-0.5 -left-0.5', 'border-t-2 border-l-2'],
              ['top-0 right-0', '-top-0.5 -right-0.5', 'border-t-2 border-r-2'],
              ['bottom-0 left-0', '-bottom-0.5 -left-0.5', 'border-b-2 border-l-2'],
              ['bottom-0 right-0', '-bottom-0.5 -right-0.5', 'border-b-2 border-r-2'],
            ].map(([, pos, border], i) => (
              <div key={i} className={`absolute ${pos} w-4 h-4 border-emerald-400 ${border}`} style={{ borderColor: 'rgba(52,211,153,0.6)' }} />
            ))}
          </div>
        </>
      )}

      {/* ── Center Play/Pause Pulse ── */}
      {!isPlaying && (
        <button
          type="button"
          onClick={togglePlay}
          aria-label={isPlaying ? "Pause video preview" : "Play video preview"}
          className="absolute inset-0 flex items-center justify-center z-20 pointer-events-auto bg-transparent focus:outline-none"
        >
          <div className="w-20 h-20 rounded-full bg-black/60 backdrop-blur-md flex items-center justify-center border border-white/20 shadow-2xl hover:bg-black/80 transition-all">
            <Play fill="white" size={32} className="translate-x-0.5 text-white" aria-hidden="true" />
          </div>
        </button>
      )}

      {/* ── Controls Bar ── */}
      <div
        className="absolute bottom-0 left-0 right-0 z-30 transition-all duration-300"
        style={{ opacity: showControls || !isPlaying ? 1 : 0, pointerEvents: showControls || !isPlaying ? 'auto' : 'none' }}
      >
        {/* Gradient scrim */}
        <div className="absolute inset-0 bg-gradient-to-t from-black via-black/80 to-transparent pointer-events-none" />

        <div className="relative px-5 pb-5 pt-12 space-y-3">
          {/* Title */}
          <div className="mb-1">
            <p className="text-white font-bold text-sm leading-tight truncate">{title}</p>
            <p className="text-slate-300 text-[9px] uppercase tracking-widest font-black">Excerpt AI Clip</p>
          </div>

          {/* Progress bar */}
          <div
            ref={progressRef}
            role="slider"
            tabIndex={0}
            aria-label="Video playback progress"
            aria-valuenow={Math.round(progress * 100)}
            aria-valuemin={0}
            aria-valuemax={100}
            className="relative h-1.5 rounded-full bg-white/20 cursor-pointer group/prog overflow-visible focus:outline-none focus:ring-1 focus:ring-primary"
            onMouseDown={onProgressMouseDown}
            onKeyDown={(e) => {
              if (e.key === 'ArrowRight') seek(Math.min(endTime, (videoRef.current?.currentTime || startTime) + 2));
              if (e.key === 'ArrowLeft') seek(Math.max(startTime, (videoRef.current?.currentTime || startTime) - 2));
            }}
          >
            <div
              className="h-full rounded-full bg-primary transition-none"
              style={{ width: `${progress * 100}%` }}
            />
            {/* Thumb */}
            <div
              className="absolute top-1/2 -translate-y-1/2 w-3.5 h-3.5 rounded-full bg-white shadow-lg border-2 border-primary opacity-0 group-hover/prog:opacity-100 transition-opacity"
              style={{ left: `calc(${progress * 100}% - 7px)` }}
            />
          </div>

          {/* Audio Waveform Timeline & Filler Word Stripper */}
          <AudioWaveformTimeline
            words={words}
            duration={clipDuration}
            currentTime={Math.max(0, currentTime - startTime)}
            excludedWordIndices={effectiveExcludedWords}
            onSeek={(relTime) => seek(startTime + relTime)}
            onToggleExcludeWord={handleToggleExcludeWord}
            onSetExcludedWords={handleSetExcludedWords}
          />

          {/* Time + speed */}
          <div className="flex items-center justify-between text-[10px] font-bold">
            <span className="px-1.5 py-0.5 rounded bg-black/40 text-slate-200 font-mono">
              {formatTime(currentTime - startTime)} / {formatTime(clipDuration)}
            </span>
            <button
              type="button"
              onClick={cycleSpeed}
              aria-label={`Playback speed: ${PLAYBACK_SPEEDS[speedIdx]}x. Click to change.`}
              className="px-2 py-0.5 rounded bg-[#111827] hover:bg-[#1f2937] border border-white/15 text-white text-[9px] font-black tracking-wider transition-colors"
            >
              {PLAYBACK_SPEEDS[speedIdx]}×
            </button>
          </div>

          {/* Main controls row */}
          <div className="flex items-center justify-between gap-3">
            {/* Left: skip back */}
            <button
              type="button"
              onClick={() => seek(startTime)}
              className="text-slate-300 hover:text-white transition-colors p-1"
              aria-label="Restart video"
              title="Restart (↑)"
            >
              <SkipBack size={20} aria-hidden="true" />
            </button>

            {/* Play/Pause */}
            <button
              type="button"
              onClick={togglePlay}
              aria-label={isPlaying ? "Pause video" : "Play video"}
              className="w-12 h-12 rounded-full bg-white flex items-center justify-center shadow-xl hover:scale-105 active:scale-95 transition-all flex-shrink-0"
            >
              {isPlaying
                ? <Pause fill="black" size={20} aria-hidden="true" />
                : <Play fill="black" size={20} className="translate-x-0.5" aria-hidden="true" />}
            </button>

            {/* Skip fwd 5s */}
            <button
              type="button"
              onClick={() => seek(Math.min(endTime, (videoRef.current?.currentTime || startTime) + 5))}
              className="text-slate-300 hover:text-white transition-colors p-1"
              aria-label="Skip forward 5 seconds"
              title="Forward 5s"
            >
              <SkipForward size={20} aria-hidden="true" />
            </button>

            {/* Volume */}
            <div
              className="relative flex items-center gap-1"
              onMouseEnter={() => setShowVolumeSlider(true)}
              onMouseLeave={() => setShowVolumeSlider(false)}
            >
              <button
                type="button"
                onClick={toggleMute}
                aria-label={isMuted ? "Unmute audio" : "Mute audio"}
                className="text-slate-300 hover:text-white transition-colors p-1"
              >
                <VolumeIcon size={18} aria-hidden="true" />
              </button>
              {showVolumeSlider && (
                <div className="absolute bottom-8 left-1/2 -translate-x-1/2 flex flex-col items-center gap-1 bg-[#1f2937]/90 backdrop-blur-md rounded-xl px-2 py-3 shadow-xl border border-white/10">
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.01}
                    aria-label="Volume level"
                    value={isMuted ? 0 : volume}
                    onChange={e => changeVolume(Number(e.target.value))}
                    className="h-20 cursor-pointer accent-primary"
                    style={{ writingMode: 'vertical-lr', direction: 'rtl' }}
                  />
                  <span className="text-[8px] text-slate-300 font-bold">{Math.round((isMuted ? 0 : volume) * 100)}%</span>
                </div>
              )}
            </div>

            {/* Fullscreen */}
            <button
              type="button"
              onClick={toggleFullscreen}
              aria-label="Toggle fullscreen"
              className="text-slate-300 hover:text-white transition-colors ml-auto p-1"
            >
              <Maximize2 size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
