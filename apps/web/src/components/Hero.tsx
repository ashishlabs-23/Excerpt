"use client";

import React from "react";
import { Button } from "@/components/ui/button";
import { Magnetic } from "@/components/animations";
import { ArrowRight, Play, Upload, ScanSearch, Scissors, Download, Link as LinkIcon, AlertCircle, Clock, CheckCircle2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";

export const Hero: React.FC = () => {
  const [url, setUrl] = React.useState("");
  const [error, setError] = React.useState("");
  const router = useRouter();

  const handleGetClips = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = url.trim();
    if (!trimmed) {
      setError("Paste a video URL to start a clip batch.");
      return;
    }
    try {
      new URL(trimmed);
      setError("");
      router.push(`/dashboard?import_url=${encodeURIComponent(trimmed)}`);
    } catch {
      setError("Use a complete URL, including http:// or https://.");
    }
  };

  const workflow = [
    { icon: Upload, label: "Source", detail: "URL or upload" },
    { icon: ScanSearch, label: "Find", detail: "Moments + hooks" },
    { icon: Scissors, label: "Review", detail: "Captions + framing" },
    { icon: Download, label: "Export", detail: "Ready-to-post MP4" },
  ];

  return (
    <section className="relative flex min-h-[100svh] flex-col items-center justify-start overflow-hidden bg-[#030712] px-4 pb-20 pt-28 text-center sm:px-6 sm:pt-32 lg:pb-28 lg:pt-36">
      <div className="pointer-events-none absolute left-[8%] top-[16%] h-[420px] w-[420px] rounded-full bg-primary/20 blur-[120px]" />
      <div className="pointer-events-none absolute bottom-[4%] right-[8%] h-[320px] w-[320px] rounded-full bg-primary/10 blur-[110px]" />

      <div className="relative z-10 mx-auto w-full max-w-6xl">
        <div className="mb-8 flex flex-wrap items-center justify-center gap-3 sm:mb-10">
          <div className="inline-flex items-center gap-2 rounded-full border border-amber-500/30 bg-[#0f172a] px-3.5 py-1.5">
            <span className="h-2 w-2 rounded-full bg-amber-400" />
            <span className="text-xs font-semibold uppercase tracking-wider text-amber-400">Clip production workspace</span>
          </div>
          <div className="inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/[0.03] px-3.5 py-1.5 text-xs font-semibold text-slate-300">
            <Clock size={13} className="text-amber-400" />
            Temporary storage · download what you want to keep
          </div>
        </div>

        <h1 className="text-[2.8rem] font-bold leading-[0.94] tracking-tighter sm:text-6xl md:text-7xl lg:text-8xl">
          <span className="block text-white">ONE RECORDING.</span>
          <span className="block text-amber-400 italic">A CLIP BATCH.</span>
        </h1>
        <p className="mx-auto mt-6 max-w-2xl text-sm leading-relaxed text-slate-300 sm:text-lg">
          Excerpt finds the moments worth reviewing, reframes them for every format, and gives you a real editor before you export.
        </p>

        <div className="relative z-20 mx-auto mt-9 max-w-2xl px-1 sm:mt-10">
          <form onSubmit={handleGetClips} suppressHydrationWarning className="relative flex items-center rounded-2xl border border-white/20 bg-[#030712] p-1.5 shadow-[0_20px_50px_rgba(0,0,0,0.5)] transition-colors focus-within:border-primary/60">
            <div className="flex items-center pl-4 text-slate-400"><LinkIcon size={18} /></div>
            <input
              type="text"
              placeholder="Paste a YouTube or direct video link"
              value={url}
              aria-label="Video URL input"
              onChange={(e) => { setUrl(e.target.value); if (error) setError(""); }}
              className="w-full bg-transparent px-4 py-3 text-xs font-semibold tracking-wide text-white outline-none placeholder:text-slate-500"
            />
            <Button type="submit" className="h-12 shrink-0 rounded-xl bg-primary px-5 text-xs font-bold uppercase tracking-wider text-slate-950 hover:bg-primary/90">
              Start batch <ArrowRight className="ml-2 h-4 w-4" />
            </Button>
          </form>
          {error && <p role="status" aria-live="polite" className="mt-2 flex items-center justify-center gap-1.5 text-xs font-bold text-rose-400"><AlertCircle size={14} /> {error}</p>}
          <p className="mt-3 text-[11px] text-slate-500">You can also upload a local file from the dashboard.</p>
        </div>

        <div className="mt-8 flex flex-col items-stretch justify-center gap-3 sm:flex-row sm:items-center sm:gap-4">
          <Magnetic strength={0.08}>
            <Link href="/dashboard">
              <Button className="h-14 w-full rounded-2xl bg-primary px-8 text-base font-black text-slate-950 shadow-2xl shadow-primary/25 hover:bg-primary/90 sm:w-auto">Open workspace <ArrowRight className="ml-2 h-5 w-5" /></Button>
            </Link>
          </Magnetic>
          <Link href="#how-it-works">
            <Button variant="outline" className="h-14 w-full rounded-2xl border-white/15 bg-slate-900/60 px-8 text-base font-bold text-white hover:bg-slate-800/80 sm:w-auto"><Play className="mr-3 h-4 w-4 fill-white" /> See the workflow</Button>
          </Link>
        </div>

        <div className="mx-auto mt-12 max-w-4xl rounded-3xl border border-white/10 bg-[#0c111d]/90 p-4 text-left shadow-2xl sm:p-6">
          <div className="mb-4 flex items-center justify-between gap-4">
            <div>
              <p className="text-[10px] font-black uppercase tracking-[0.24em] text-amber-400">A calmer way to make clips</p>
              <h2 className="mt-1 text-lg font-bold tracking-tight text-white sm:text-xl">Move from source to export without losing the editorial decisions.</h2>
            </div>
            <CheckCircle2 className="hidden h-5 w-5 shrink-0 text-emerald-400 sm:block" />
          </div>
          <div className="grid gap-2 sm:grid-cols-4">
            {workflow.map(({ icon: Icon, label, detail }, index) => (
              <div key={label} className="relative rounded-2xl border border-white/10 bg-[#070c14] p-4">
                <div className="mb-3 flex items-center justify-between"><Icon className="h-5 w-5 text-amber-400" /><span className="text-[10px] font-black text-white/30">0{index + 1}</span></div>
                <p className="text-sm font-bold text-white">{label}</p>
                <p className="mt-1 text-xs text-slate-400">{detail}</p>
              </div>
            ))}
          </div>
        </div>

        <div className="mt-8 grid gap-3 sm:grid-cols-3">
          {[
            ["Inputs", "URL + local upload"],
            ["Formats", "1080-1920 + 1920-1080"],
            ["Review", "Transcript, crop, captions"],
          ].map(([label, value]) => <div key={label} className="rounded-2xl border border-white/10 bg-[#0f172a] px-4 py-3"><p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">{label}</p><p className="mt-1 text-sm font-semibold text-white">{value}</p></div>)}
        </div>
      </div>
    </section>
  );
};
