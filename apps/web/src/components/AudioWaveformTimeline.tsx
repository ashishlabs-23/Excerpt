'use client';

import React, { useRef, useEffect, useState, useCallback, useMemo } from 'react';
import { Scissors, RotateCcw, Zap, Check, AlertCircle } from 'lucide-react';

export const FILLER_WORDS = new Set(['um', 'uh', 'like', 'actually', 'basically']);

export function normalizeWord(word: string): string {
  return word.toLowerCase().replace(/[^a-z]/g, '');
}

export function isFillerWord(word: string): boolean {
  return FILLER_WORDS.has(normalizeWord(word));
}

export interface WordTiming {
  word: string;
  start: number;
  end: number;
}

export interface AudioWaveformTimelineProps {
  words?: WordTiming[];
  duration: number;
  currentTime: number;
  excludedWordIndices?: Set<number>;
  onSeek: (timeSec: number) => void;
  onToggleExcludeWord?: (index: number) => void;
  onSetExcludedWords?: (indices: Set<number>) => void;
  className?: string;
  height?: number;
}

export const AudioWaveformTimeline: React.FC<AudioWaveformTimelineProps> = ({
  words = [],
  duration,
  currentTime,
  excludedWordIndices = new Set(),
  onSeek,
  onToggleExcludeWord,
  onSetExcludedWords,
  className = '',
  height = 48,
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const isDragging = useRef(false);
  const [hoveredFiller, setHoveredFiller] = useState<{ index: number; word: string; start: number } | null>(null);

  // Normalize words to relative timeline [0, duration]
  const normalizedWords = useMemo(() => {
    if (!words || words.length === 0) return [];
    const minStart = Math.min(...words.map(w => w.start));
    // If words start after duration or > 0 while clip is 0-based, offset to 0
    const offset = duration > 0 && minStart >= duration ? minStart : (minStart > 5 ? minStart : 0);
    return words.map((w, index) => ({
      index,
      word: w.word,
      clean: normalizeWord(w.word),
      isFiller: isFillerWord(w.word),
      start: Math.max(0, w.start - offset),
      end: Math.max(0, w.end - offset),
    }));
  }, [words, duration]);

  // Find all filler word indices
  const fillerIndices = useMemo(() => {
    return normalizedWords.filter(w => w.isFiller).map(w => w.index);
  }, [normalizedWords]);

  // Check how many filler words are currently stripped / excluded
  const strippedFillerCount = useMemo(() => {
    return fillerIndices.filter(idx => excludedWordIndices.has(idx)).length;
  }, [fillerIndices, excludedWordIndices]);

  const areAllFillersStripped = fillerIndices.length > 0 && strippedFillerCount === fillerIndices.length;

  // 1-Click Toggle: Strip all filler words or Restore them
  const handleToggleAllFillers = useCallback(() => {
    if (!onSetExcludedWords) return;

    if (areAllFillersStripped) {
      // Restore all filler words
      const next = new Set(excludedWordIndices);
      fillerIndices.forEach(idx => next.delete(idx));
      onSetExcludedWords(next);
    } else {
      // Strip all filler words
      const next = new Set(excludedWordIndices);
      fillerIndices.forEach(idx => next.add(idx));
      onSetExcludedWords(next);
    }
  }, [areAllFillersStripped, excludedWordIndices, fillerIndices, onSetExcludedWords]);

  // Canvas drawing routine
  const drawWaveform = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const rect = canvas.getBoundingClientRect();
    const width = rect.width || canvas.width / dpr || 300;
    const renderHeight = height;

    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(renderHeight * dpr);
    ctx.scale(dpr, dpr);

    ctx.clearRect(0, 0, width, renderHeight);

    if (duration <= 0) {
      // Empty placeholder waveform
      ctx.fillStyle = '#334155';
      ctx.fillRect(0, renderHeight / 2 - 1, width, 2);
      return;
    }

    const barWidth = 2.5;
    const barGap = 1.5;
    const step = barWidth + barGap;
    const numBars = Math.max(10, Math.floor(width / step));
    const centerY = renderHeight / 2;
    const maxBarHeight = renderHeight - 8;

    const playheadX = Math.max(0, Math.min(width, (currentTime / duration) * width));

    for (let i = 0; i < numBars; i++) {
      const x = i * step;
      const barTime = (i / numBars) * duration;

      // Find if this bar intersects any word
      const matchedWord = normalizedWords.find(w => barTime >= w.start && barTime <= w.end);
      const isSpeech = Boolean(matchedWord);
      const isFiller = Boolean(matchedWord?.isFiller);
      const isExcluded = Boolean(matchedWord && excludedWordIndices.has(matchedWord.index));
      const isPlayed = x <= playheadX;

      // Deterministic pseudo-speech amplitude envelope
      let amplitude: number;
      if (isSpeech && matchedWord) {
        // Natural speech modulation combining word hash and position
        const wordHash = matchedWord.clean.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0);
        const harmonic = Math.sin((i * 0.7) + (wordHash % 7)) * 0.25 + Math.cos((i * 0.3) + (matchedWord.index * 1.5)) * 0.2;
        amplitude = Math.max(0.35, Math.min(0.95, 0.6 + harmonic));
      } else {
        // Ambient noise floor in non-speech intervals
        const noise = Math.sin(i * 1.2) * 0.03 + Math.cos(i * 0.8) * 0.02;
        amplitude = Math.max(0.08, 0.12 + noise);
      }

      if (isExcluded) {
        amplitude = Math.max(0.06, amplitude * 0.35); // Dimmed when cut/muted
      }

      const barH = Math.max(3, amplitude * maxBarHeight);
      const topY = centerY - barH / 2;

      // Choose bar styling
      if (isFiller) {
        if (isExcluded) {
          // Excluded/cut filler word: dimmed red with cut marker
          ctx.fillStyle = isPlayed ? 'rgba(239, 68, 68, 0.45)' : 'rgba(239, 68, 68, 0.25)';
        } else {
          // Active filler word: bright warning amber/rose highlight
          ctx.fillStyle = isPlayed ? '#f59e0b' : '#fb7185';
        }
      } else if (isExcluded) {
        // Normal excluded word
        ctx.fillStyle = isPlayed ? 'rgba(148, 163, 184, 0.35)' : 'rgba(100, 116, 139, 0.2)';
      } else if (isSpeech) {
        // Active speech bar
        ctx.fillStyle = isPlayed ? '#6366f1' : '#475569';
      } else {
        // Pause / silence bar
        ctx.fillStyle = isPlayed ? '#4338ca' : '#1e293b';
      }

      // Draw rounded bar
      ctx.beginPath();
      const radius = barWidth / 2;
      ctx.roundRect ? ctx.roundRect(x, topY, barWidth, barH, radius) : ctx.rect(x, topY, barWidth, barH);
      ctx.fill();

      // If word is excluded, draw a diagonal cut hatch across the bar center
      if (isExcluded && isSpeech) {
        ctx.strokeStyle = 'rgba(239, 68, 68, 0.7)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x - 1, centerY - 3);
        ctx.lineTo(x + barWidth + 1, centerY + 3);
        ctx.stroke();
      }
    }

    // Draw filler word boundary zones on top
    normalizedWords.forEach(w => {
      if (!w.isFiller) return;
      const xStart = (w.start / duration) * width;
      const xEnd = (w.end / duration) * width;
      const zoneW = Math.max(6, xEnd - xStart);
      const isCut = excludedWordIndices.has(w.index);

      // Warning pill header for filler words
      ctx.fillStyle = isCut ? 'rgba(239, 68, 68, 0.15)' : 'rgba(245, 158, 11, 0.15)';
      ctx.fillRect(xStart, 0, zoneW, 3);
    });

    // Draw synchronized playhead line
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(playheadX, 0);
    ctx.lineTo(playheadX, renderHeight);
    ctx.stroke();

    // Playhead head marker
    ctx.fillStyle = '#6366f1';
    ctx.beginPath();
    ctx.arc(playheadX, 4, 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1;
    ctx.stroke();
  }, [duration, currentTime, normalizedWords, excludedWordIndices, height]);

  // Redraw when props change
  useEffect(() => {
    drawWaveform();
  }, [drawWaveform]);

  // Handle resize
  useEffect(() => {
    const handleResize = () => {
      drawWaveform();
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [drawWaveform]);

  // Interactive scrubbing
  const handleSeekFromClientX = useCallback(
    (clientX: number) => {
      if (!canvasRef.current || duration <= 0) return;
      const rect = canvasRef.current.getBoundingClientRect();
      const pct = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      onSeek(pct * duration);
    },
    [duration, onSeek]
  );

  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    isDragging.current = true;
    handleSeekFromClientX(e.clientX);

    const onMouseMove = (ev: MouseEvent) => {
      if (isDragging.current) {
        handleSeekFromClientX(ev.clientX);
      }
    };

    const onMouseUp = () => {
      isDragging.current = false;
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  };

  const handleTouchStart = (e: React.TouchEvent<HTMLCanvasElement>) => {
    if (e.touches.length === 0) return;
    isDragging.current = true;
    handleSeekFromClientX(e.touches[0].clientX);

    const onTouchMove = (ev: TouchEvent) => {
      if (isDragging.current && ev.touches.length > 0) {
        handleSeekFromClientX(ev.touches[0].clientX);
      }
    };

    const onTouchEnd = () => {
      isDragging.current = false;
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', onTouchEnd);
    };

    window.addEventListener('touchmove', onTouchMove);
    window.addEventListener('touchend', onTouchEnd);
  };

  const handleCanvasMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!canvasRef.current || duration <= 0) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const hoverTime = pct * duration;

    const filler = normalizedWords.find(w => w.isFiller && hoverTime >= w.start && hoverTime <= w.end);
    if (filler) {
      setHoveredFiller({ index: filler.index, word: filler.word, start: filler.start });
    } else {
      setHoveredFiller(null);
    }
  };

  return (
    <div
      ref={containerRef}
      className={`relative w-full rounded-xl bg-[#090d16]/90 border border-[#1e293b]/70 p-2.5 space-y-2 select-none ${className}`}
    >
      {/* Header toolbar: Filler Word Stripper Controls */}
      <div className="flex items-center justify-between text-xs px-1">
        <div className="flex items-center gap-2">
          <span className="text-[10px] uppercase font-black tracking-widest text-slate-400 flex items-center gap-1.5">
            <span className="w-1.5 h-1.5 rounded-full bg-primary animate-pulse" />
            Audio Waveform & Speech
          </span>

          {fillerIndices.length > 0 ? (
            <span
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold border transition-colors ${
                areAllFillersStripped
                  ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'
                  : 'bg-amber-500/10 text-amber-300 border-amber-500/30'
              }`}
            >
              {areAllFillersStripped ? (
                <>
                  <Check size={11} />
                  <span>{`${fillerIndices.length} Fillers Stripped`}</span>
                </>
              ) : (
                <>
                  <AlertCircle size={11} />
                  <span>{`${fillerIndices.length - strippedFillerCount} Fillers Active`}</span>
                </>
              )}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-slate-800 text-slate-400 border border-slate-700">
              Clean Audio
            </span>
          )}
        </div>

        {/* 1-Click Filler Word Stripper Button */}
        {fillerIndices.length > 0 && onSetExcludedWords && (
          <button
            type="button"
            onClick={handleToggleAllFillers}
            aria-label={
              areAllFillersStripped
                ? 'Restore all stripped filler words'
                : 'Strip all filler words non-destructively'
            }
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[10px] font-black uppercase tracking-wider transition-all shadow-sm ${
              areAllFillersStripped
                ? 'bg-[#1e293b] hover:bg-[#334155] text-slate-200 border border-slate-600'
                : 'bg-gradient-to-r from-amber-500 to-rose-500 hover:from-amber-400 hover:to-rose-400 text-black shadow-amber-500/20 active:scale-95'
            }`}
          >
            {areAllFillersStripped ? (
              <>
                <RotateCcw size={12} />
                <span>Restore All Fillers</span>
              </>
            ) : (
              <>
                <Scissors size={12} />
                <span>{`Strip ${fillerIndices.length} Filler Words`}</span>
              </>
            )}
          </button>
        )}
      </div>

      {/* Waveform Track Container */}
      <div className="relative w-full rounded-lg bg-black/40 border border-white/5 overflow-hidden">
        <canvas
          ref={canvasRef}
          role="slider"
          aria-label="Audio waveform timeline scrubber"
          aria-valuenow={Math.round(currentTime)}
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          tabIndex={0}
          onMouseDown={handleMouseDown}
          onTouchStart={handleTouchStart}
          onMouseMove={handleCanvasMouseMove}
          onMouseLeave={() => setHoveredFiller(null)}
          onKeyDown={e => {
            if (e.key === 'ArrowRight') onSeek(Math.min(duration, currentTime + 1));
            if (e.key === 'ArrowLeft') onSeek(Math.max(0, currentTime - 1));
          }}
          className="w-full cursor-pointer block focus:outline-none focus:ring-1 focus:ring-primary/60"
          style={{ height: `${height}px` }}
        />

        {/* Filler Word Hover Tooltip */}
        {hoveredFiller && (
          <div
            className="absolute top-1 pointer-events-none transform -translate-x-1/2 px-2 py-0.5 rounded bg-black/90 border border-amber-500/50 text-[10px] text-amber-300 font-bold shadow-lg z-20 whitespace-nowrap"
            style={{
              left: `${(hoveredFiller.start / duration) * 100}%`,
            }}
          >
            Filler: &ldquo;{hoveredFiller.word}&rdquo; {excludedWordIndices.has(hoveredFiller.index) ? '(Muted)' : ''}
          </div>
        )}
      </div>

      {/* Legend / Info footer */}
      <div className="flex items-center justify-between text-[9px] text-slate-400 font-mono px-1">
        <div className="flex items-center gap-3">
          <span className="flex items-center gap-1">
            <span className="w-2 h-2 rounded-sm bg-[#6366f1]" /> Speech
          </span>
          <span className="flex items-center gap-1">
            <span className="w-2 h-2 rounded-sm bg-gradient-to-r from-amber-500 to-rose-500" /> Filler Word
          </span>
          <span className="flex items-center gap-1">
            <span className="w-2 h-2 rounded-sm bg-red-500/40 border border-red-500/70" /> Cut / Skipped
          </span>
        </div>
        <span>{duration > 0 ? `${duration.toFixed(1)}s audio` : '0.0s'}</span>
      </div>
    </div>
  );
};
