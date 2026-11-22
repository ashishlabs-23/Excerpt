import Link from 'next/link';
import { Home } from 'lucide-react';

export default function NotFound() {
  return (
    <main className="bg-[#030712] min-h-screen flex items-center justify-center p-6 font-sans antialiased">
      {/* Background glow */}
      <div
        className="absolute top-1/3 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[500px] h-[500px] bg-primary/10 blur-[120px] rounded-full pointer-events-none"
        aria-hidden="true"
      />

      <div className="relative z-10 max-w-lg w-full text-center">
        {/* Large animated 404 */}
        <div
          aria-hidden="true"
          className="text-[8rem] sm:text-[11rem] font-black tracking-tighter leading-none mb-4 select-none"
        >
          <span className="text-white/10">4</span>
          <span className="text-primary animate-pulse">0</span>
          <span className="text-white/10">4</span>
        </div>

        <h1 className="text-2xl sm:text-3xl font-black text-white tracking-tight mb-3">
          Page Not Found
        </h1>
        <p className="text-slate-400 text-sm mb-8 leading-relaxed max-w-sm mx-auto">
          The page you&apos;re looking for doesn&apos;t exist or has been moved.
        </p>

        <Link
          href="/"
          className="inline-flex items-center gap-2 px-8 py-3.5 rounded-2xl bg-primary text-slate-950 font-black text-sm hover:bg-primary/90 transition-all hover:scale-105 shadow-lg shadow-primary/20"
        >
          <Home className="w-4 h-4" aria-hidden="true" />
          Take Me Home
        </Link>
      </div>
    </main>
  );
}
