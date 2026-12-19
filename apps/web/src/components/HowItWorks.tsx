"use client";

import React, { useRef } from "react";
import { motion, useInView, useScroll, useTransform } from "framer-motion";
import { Upload, ScanSearch, SlidersHorizontal, Download, Check } from "lucide-react";

interface StepItem { id: number; title: string; description: string; detail: string; }
const stepIcons = [Upload, ScanSearch, SlidersHorizontal, Download];

export const HowItWorks: React.FC = () => {
  const containerRef = useRef(null);
  const isInView = useInView(containerRef, { once: true, margin: "-100px" });
  const { scrollYProgress } = useScroll({ target: containerRef, offset: ["start end", "end start"] });
  const lineHeight = useTransform(scrollYProgress, [0, 1], ["0%", "100%"]);

  const steps: StepItem[] = [
    { id: 1, title: "Bring in the source", description: "Paste a supported video URL or upload a local file. Set the intent, target count, and output profile before generation.", detail: "Source + brief" },
    { id: 2, title: "Find the moments", description: "Excerpt analyzes speech, scenes, faces, and pacing to surface candidate clips with a reason to review each one.", detail: "Analysis + candidate queue" },
    { id: 3, title: "Refine the cut", description: "Open a clip in the editor to trim, edit the transcript, style captions, adjust the crop, and preview the result in a social frame.", detail: "Transcript + framing + captions" },
    { id: 4, title: "Export the version", description: "Render a high-quality MP4 in the selected format. Copy platform metadata when you are ready to hand the clip off or publish it elsewhere.", detail: "Verified export handoff" },
  ];

  return (
    <section id="how-it-works" className="relative overflow-hidden border-t border-[#1f2937]/50 bg-[#030712] px-4 py-20 sm:px-6 sm:py-24">
      <div className="relative z-10 mx-auto max-w-5xl" ref={containerRef}>
        <motion.div className="mb-14 max-w-2xl" initial={{ opacity: 0, y: 25 }} animate={isInView ? { opacity: 1, y: 0 } : {}} transition={{ duration: 0.55 }}>
          <span className="inline-block rounded-full bg-primary/10 px-4 py-2 text-sm font-medium text-primary">How Excerpt works</span>
          <h2 className="mt-5 text-3xl font-black tracking-tight text-white sm:text-4xl md:text-5xl">A visible path from <span className="text-primary">source to short.</span></h2>
          <p className="mt-4 max-w-xl text-base leading-relaxed text-slate-300 sm:text-lg">The AI does the heavy scanning. You keep the final editorial decisions in a focused review loop.</p>
        </motion.div>

        <div className="relative">
          <div className="absolute bottom-0 left-[23px] top-0 hidden w-0.5 bg-white/5 md:block"><motion.div className="h-full w-full origin-top bg-gradient-to-b from-primary to-primary/20" style={{ height: lineHeight }} /></div>
          <div className="space-y-10 sm:space-y-12">
            {steps.map((step, index) => <StepCard key={step.id} step={step} index={index} IconComponent={stepIcons[index]} isLast={index === steps.length - 1} isInView={isInView} />)}
          </div>
        </div>
      </div>
    </section>
  );
};

function StepCard({ step, index, IconComponent, isLast, isInView }: { step: StepItem; index: number; IconComponent: React.ComponentType<{ className?: string }>; isLast: boolean; isInView: boolean }) {
  return (
    <motion.div className="relative flex flex-col gap-5 md:flex-row md:items-start md:gap-8" initial={{ opacity: 0, x: index % 2 === 0 ? -20 : 20 }} animate={isInView ? { opacity: 1, x: 0 } : {}} transition={{ duration: 0.5, delay: index * 0.1 }}>
      <div className="relative z-10 flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-primary text-white shadow-lg shadow-primary/20"><IconComponent className="h-6 w-6" />{isLast && <span className="absolute -right-1 -top-1 rounded-full bg-emerald-500 p-1"><Check className="h-2.5 w-2.5" /></span>}</div>
      <div className="flex-grow pt-1"><span className="rounded bg-primary/10 px-2 py-1 text-[10px] font-bold uppercase tracking-widest text-primary">Step 0{step.id}</span><h3 className="mt-3 text-xl font-black tracking-tight text-white sm:text-2xl">{step.title}</h3><p className="mt-3 max-w-2xl text-base leading-relaxed text-slate-300 sm:text-lg">{step.description}</p><div className="mt-4 inline-flex items-center gap-2 rounded-xl border border-white/10 bg-slate-900/60 px-3 py-2 text-xs text-slate-300"><span className="h-1.5 w-1.5 rounded-full bg-primary" />{step.detail}</div></div>
      <div className="hidden w-52 shrink-0 rounded-2xl border border-[#1f2937] bg-gradient-to-br from-[#111827] to-[#030712] p-4 lg:block"><div className="flex h-24 items-center justify-center rounded-xl border border-white/5 bg-[#0a0f1c]"><div className="text-center"><div className="mx-auto mb-2 flex h-9 w-9 items-center justify-center rounded-xl bg-primary/10 text-primary"><IconComponent className="h-4 w-4" /></div><p className="text-[10px] font-bold text-white">{step.detail}</p><p className="mt-1 text-[9px] text-slate-500">Excerpt workspace</p></div></div></div>
    </motion.div>
  );
}
