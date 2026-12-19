"use client";

import React, { useRef } from "react";
import { motion, useInView } from "framer-motion";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ScanSearch, Type, Maximize, FileText, Layers3, ShieldCheck } from "lucide-react";
import Link from "next/link";

const features = [
  { title: "Moment detection", description: "Surface hooks, speaker turns, scene changes, and candidate moments so you start with a review queue—not a blank timeline.", icon: ScanSearch },
  { title: "Transcript editing", description: "Click into the transcript, edit words, remove filler, and turn the written cut into the rendered cut.", icon: FileText },
  { title: "Caption-safe layouts", description: "Style animated captions and position them with the clip’s faces and output safe zones in mind.", icon: Type },
  { title: "Speaker-aware reframing", description: "Keep the active speaker visible in vertical clips, with a clean fallback when the source needs a wider composition.", icon: Maximize },
  { title: "Two output profiles", description: "Review vertical 1080-1920 clips for short-form channels or export a 1920-1080 landscape version from the same source.", icon: Layers3 },
  { title: "Delivery you can verify", description: "Export a real MP4 and keep the workflow explicit about what is ready, what needs review, and what is still coming soon.", icon: ShieldCheck },
];

export const Features: React.FC = () => {
  const ref = useRef(null);
  const isInView = useInView(ref, { once: true, margin: "-100px" });

  return (
    <section id="features" className="relative overflow-hidden bg-[#030712] px-4 py-20 sm:px-6 sm:py-24">
      <div className="pointer-events-none absolute left-0 top-1/3 h-64 w-64 rounded-full bg-primary/5 blur-[100px]" />
      <div className="relative z-10 mx-auto max-w-6xl">
        <motion.div ref={ref} initial={{ opacity: 0, y: 25 }} animate={isInView ? { opacity: 1, y: 0 } : {}} transition={{ duration: 0.55 }} className="mb-12 max-w-2xl">
          <span className="inline-block rounded-full bg-primary/10 px-4 py-2 text-sm font-medium text-primary">The clip workspace</span>
          <h2 className="mt-5 text-3xl font-black tracking-tight text-white sm:text-4xl md:text-5xl">AI gets you to the <span className="text-primary">reviewable moment.</span></h2>
          <p className="mt-4 text-base leading-relaxed text-slate-300 sm:text-lg">Excerpt keeps selection, reframing, captions, and export in one visible loop so you can improve the clip before it leaves the workspace.</p>
        </motion.div>

        <div className="grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-3">
          {features.map(({ title, description, icon: Icon }, index) => (
            <motion.div key={title} initial={{ opacity: 0, y: 24 }} animate={isInView ? { opacity: 1, y: 0 } : {}} transition={{ duration: 0.45, delay: index * 0.06 }}>
              <Card className="group h-full rounded-2xl border-[#1f2937] bg-[#111827]/50 p-6 backdrop-blur-md transition-colors hover:border-primary/40 sm:p-7">
                <div className="mb-6 flex h-12 w-12 items-center justify-center rounded-2xl bg-primary/10 text-primary"><Icon size={25} /></div>
                <h3 className="mb-3 text-xl font-bold tracking-tight text-white">{title}</h3>
                <p className="text-sm leading-relaxed text-slate-300">{description}</p>
                <div className="mt-6 h-px w-12 bg-primary/40 transition-all duration-300 group-hover:w-20" />
              </Card>
            </motion.div>
          ))}
        </div>

        <motion.div initial={{ opacity: 0, y: 18 }} whileInView={{ opacity: 1, y: 0 }} viewport={{ once: true }} className="mt-12 flex flex-col items-start justify-between gap-5 rounded-3xl border border-[#1f2937] bg-[#0d1117] p-6 sm:flex-row sm:items-center sm:p-8">
          <div><h3 className="text-xl font-bold text-white">Bring one source. Leave with a review-ready batch.</h3><p className="mt-2 text-sm text-slate-300">Start with the dashboard, then open the editor only when a clip needs your judgment.</p></div>
          <Link href="/dashboard" className="w-full shrink-0 sm:w-auto"><Button className="w-full rounded-xl bg-primary px-7 py-6 font-black text-slate-950 hover:bg-primary/90 sm:w-auto">Open dashboard</Button></Link>
        </motion.div>
      </div>
    </section>
  );
};
