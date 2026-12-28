import type { Metadata, Viewport } from "next";
import "./globals.css";
import { AuthProvider } from "@/components/AuthProvider";
import { ErrorBoundary } from "@/components/ErrorBoundary";

export const metadata: Metadata = {
  title: "Excerpt | Premium AI Video Clipping",
  description: "Transform long videos into premium viral clips with AI.",
  keywords: ["AI video editing", "viral clips", "video automation", "short form video"],
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="scroll-smooth dark" suppressHydrationWarning>
      <body className="relative font-sans antialiased min-h-screen overflow-x-hidden selection:bg-primary/30" suppressHydrationWarning>
        <div className="fixed inset-0 cyber-grid opacity-20 pointer-events-none" />
        <div className="relative z-10 flex flex-col min-h-screen">
          <AuthProvider>
            <ErrorBoundary>{children}</ErrorBoundary>
          </AuthProvider>
        </div>
      </body>
    </html>
  );
}
