import React from 'react';
import { cn } from '@/lib/utils';

interface SkeletonProps {
  className?: string;
  variant?: 'text' | 'circular' | 'rectangular';
  width?: string | number;
  height?: string | number;
  /** Number of text lines to render (only for `variant="text"`). */
  lines?: number;
}

function SkeletonBase({
  className,
  style,
}: {
  className?: string;
  style?: React.CSSProperties;
}) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        'animate-pulse bg-white/5 rounded-md',
        className
      )}
      style={style}
    />
  );
}

export function Skeleton({
  className,
  variant = 'rectangular',
  width,
  height,
  lines = 3,
}: SkeletonProps): React.JSX.Element {
  const style: React.CSSProperties = {
    width: typeof width === 'number' ? `${width}px` : width,
    height: typeof height === 'number' ? `${height}px` : height,
  };

  if (variant === 'circular') {
    return (
      <SkeletonBase
        className={cn('rounded-full', className)}
        style={style}
      />
    );
  }

  if (variant === 'text') {
    return (
      <div className={cn('space-y-2', className)} role="status" aria-label="Loading…">
        {Array.from({ length: lines }).map((_, i) => (
          <SkeletonBase
            key={i}
            className={cn('h-3 rounded', i === lines - 1 && lines > 1 ? 'w-2/3' : 'w-full')}
          />
        ))}
      </div>
    );
  }

  // rectangular (default)
  return (
    <SkeletonBase
      className={cn('w-full h-4', className)}
      style={style}
    />
  );
}

/** Pre-composed skeleton for a typical job card. */
export function JobCardSkeleton() {
  return (
    <div
      aria-hidden="true"
      className="w-[320px] sm:w-[360px] shrink-0 snap-start p-5 rounded-[24px] border border-white/5 bg-white/[0.01] flex flex-col gap-4"
    >
      {/* Header row */}
      <div className="flex items-start gap-4">
        <Skeleton variant="rectangular" className="w-16 h-16 rounded-xl shrink-0" />
        <div className="flex-grow space-y-2 pt-1">
          <Skeleton className="h-2 w-1/3" />
          <Skeleton className="h-3 w-4/5" />
          <Skeleton className="h-2 w-1/4" />
        </div>
      </div>
      {/* Progress bar */}
      <Skeleton className="h-1 w-full rounded-full" />
      {/* Action row */}
      <Skeleton className="h-7 w-full rounded-lg" />
    </div>
  );
}
