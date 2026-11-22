'use client';

import { useEffect } from 'react';
import { AlertTriangle, RefreshCw, Home } from 'lucide-react';
import Link from 'next/link';

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('[GlobalError]', error);
  }, [error]);

  const isDev = process.env.NODE_ENV === 'development';

  return (
    <html lang="en">
      <body className="bg-[#030712] min-h-screen flex items-center justify-center p-6 font-sans antialiased">
        <div className="max-w-lg w-full text-center">
          {/* Icon */}
          <div className="flex justify-center mb-6">
            <div className="w-20 h-20 rounded-2xl bg-red-500/10 border border-red-500/20 flex items-center justify-center">
              <AlertTriangle className="w-10 h-10 text-red-400" aria-hidden="true" />
            </div>
          </div>

          {/* Heading */}
          <h1 className="text-3xl font-black text-white tracking-tight mb-3">
            Something went wrong
          </h1>
          <p className="text-slate-400 text-sm mb-6 leading-relaxed">
            An unexpected error occurred. We&apos;ve logged it and will look into it.
            <br />
            Try again or return to the dashboard.
          </p>

          {/* Dev info */}
          {isDev && (error.message || error.digest) && (
            <div className="mb-6 p-4 rounded-xl bg-red-950/30 border border-red-500/20 text-left">
              {error.message && (
                <p className="text-xs font-mono text-red-300 break-all mb-1">{error.message}</p>
              )}
              {error.digest && (
                <p className="text-[10px] font-mono text-red-400/60">digest: {error.digest}</p>
              )}
            </div>
          )}

          {/* Actions */}
          <div className="flex flex-col sm:flex-row gap-3 justify-center">
            <button
              type="button"
              onClick={reset}
              aria-label="Try the action again"
              className="inline-flex items-center justify-center gap-2 px-6 py-3 rounded-xl bg-primary text-slate-950 font-bold text-sm hover:bg-primary/90 transition-colors"
            >
              <RefreshCw className="w-4 h-4" aria-hidden="true" />
              Try Again
            </button>

            <Link
              href="/"
              className="inline-flex items-center justify-center gap-2 px-6 py-3 rounded-xl border border-white/15 bg-white/5 text-white font-bold text-sm hover:bg-white/10 transition-colors"
            >
              <Home className="w-4 h-4" aria-hidden="true" />
              Go Home
            </Link>
          </div>
        </div>
      </body>
    </html>
  );
}
