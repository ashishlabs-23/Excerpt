"use client";

import React, { useEffect } from "react";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { useAuth } from "@/components/AuthProvider";

export function AuthGate({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  const router = useRouter();

  // Auth temporarily bypassed until scaling — uncomment below to enforce login
  // useEffect(() => {
  //   if (!loading && !user) {
  //     router.replace("/auth");
  //   }
  // }, [loading, user, router]);
  //
  // if (loading || !user) {
  //   return (
  //     <div className="flex h-screen w-full items-center justify-center bg-[#030712] text-slate-300">
  //       <div className="flex flex-col items-center gap-3">
  //         <Loader2 className="h-7 w-7 animate-spin text-primary" />
  //         <span className="text-xs font-semibold uppercase tracking-widest text-slate-400">
  //           Verifying session...
  //         </span>
  //       </div>
  //     </div>
  //   );
  // }

  return <>{children}</>;
}
