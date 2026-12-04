> [!IMPORTANT]
> ## Live Production Env & Keys Checklist (Do Later)
> Before running full production workloads on **Render** (`https://excerpt-api.onrender.com`) + **Firebase Hosting** (`https://excerpt-d0ab8.web.app`):
> 1. **Render Environment (`excerpt-api`)**:
>    - Set `CORS_ORIGIN=https://excerpt-d0ab8.web.app,https://excerpt-d0ab8.firebaseapp.com`
>    - Set `PUBLIC_BASE_URL=https://excerpt-api.onrender.com`
>    - Set `SUPABASE_SERVICE_ROLE_KEY` (so `/health/details` moves from `database: local_fallback` to `connected`)
>    - Rotate & update failing API keys (`.env` returned HTTP 400/401): `GEMINI_API_KEY` / `GOOGLE_AI_API_KEY`, `ELEVENLABS_API_KEY`, `GOOGLE_TTS_API_KEY`
>    - Add `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY` (and enable Firestore in Firebase Console if using Firestore)
>    - Ensure no Windows `FFMPEG_PATH` / `FFPROBE_PATH` values are set on Render Linux
>    - Keep `ENABLE_CLEAN_CLIP_UPLOAD=false` (default) to halve render upload bandwidth/disk usage; upgrade Render off `plan: free` (512 MB RAM / 15m idle spin-down) for heavy 1080p/4K jobs
> 2. **Security Cleanup**:
>    - Rotate the Render API key (`rnd_...`) and Firebase service account key shared during setup, and re-enable `AuthGate` before opening publicly.
>
> ### ⚡ Quick Windows `.bat` Shortcuts
> - `start-dev.bat` — Syncs cache and launches API (`:8010`) + Web (`:3000`) in separate windows, then opens `/dashboard`.
> - `test-all.bat` — Runs `tsc --build`, cache sync, `test:core`, API tests, Web tests, and `test:qa`.
> - `deploy-firebase.bat` — Builds the Next.js static export (`NEXT_PUBLIC_API_URL=https://excerpt-api.onrender.com`) and deploys to Firebase Hosting.
> - `git-push.bat` — Pushes `master` to `origin/master` using Git's OpenSSL TLS backend.

<div align="center">

<img src="https://img.shields.io/badge/Excerpt-AI%20Video%20Clipping-orange?style=for-the-badge&logo=youtube&logoColor=white" alt="Excerpt" />

# ✂️ Excerpt — AI Video Clipping Platform

**Transform long-form videos into viral, 9:16 vertical publishable clips — automatically.**

[![TypeScript](https://img.shields.io/badge/TypeScript-5.0-blue?style=flat-square&logo=typescript)](https://typescriptlang.org)
[![Next.js](https://img.shields.io/badge/Next.js-14-black?style=flat-square&logo=next.js)](https://nextjs.org)
[![Supabase](https://img.shields.io/badge/Supabase-PostgreSQL%20%26%20RLS-3ECF8E?style=flat-square&logo=supabase)](https://supabase.com)
[![Backblaze B2](https://img.shields.io/badge/Backblaze-B2%20Cloud%20Storage-E02424?style=flat-square&logo=backblaze)](https://backblaze.com)

[📖 Documentation](docs/README.md) · [🔒 Security](SECURITY.md) · [🤝 Contributing](CONTRIBUTING.md) · [📝 Changelog](CHANGELOG.md)

</div>

---

## 🎯 What is Excerpt?

Excerpt is an **autonomous AI video clipping platform** that ingests long-form video content and automatically extracts, reframes to 9:16 vertical, captions, and prepares publication-ready clips.

```text
Source Video ──► Multimodal Perception ──► Candidate Gen ──► Contextual Director ──► 9:16 Compositing ──► B2 Delivery
```

---

## 🏛️ Authoritative Documentation & Architecture

Excerpt enforces a strict **single source of truth** documentation governance model:

```text
                    EXCERPT CANONICAL DOCS

ARCHITECTURE    How the system is built     ──► docs/architecture/
ADRs            Why decisions were made     ──► docs/adr/
CONTRACTS       What stages guarantee       ──► docs/contracts/
SECURITY        What is protected and how   ──► docs/security/
OPERATIONS      How production is run       ──► docs/operations/
TESTING         How correctness is proven   ──► docs/testing/
RESEARCH        Active research briefs      ──► docs/research/
ARCHIVE         Historical context          ──► docs/archive/
```

See the master index in [`docs/README.md`](docs/README.md).

---

## 📁 Repository Structure

```text
Excerpt/
│
├── apps/                    # Application layer (api, web)
├── packages/                # Pure deterministic engines (clipping-core)
├── benchmarks/              # Test corpora, runners, and measured output reports
│   ├── definitions/
│   ├── runners/
│   └── reports/
├── datasets/                # Evaluation datasets, gold sets, and schemas
│   ├── gold/
│   ├── benchmarks/
│   └── schemas/
├── tools/                   # Offline developer utilities and diagnostics
├── supabase/                # PostgreSQL migrations & RLS policies
│
├── docs/                    # CANONICAL SYSTEM OF RECORD
│   ├── architecture/
│   ├── adr/
│   ├── contracts/
│   ├── security/
│   ├── operations/
│   ├── testing/
│   ├── research/
│   └── archive/
│
├── README.md                # Repository overview and quickstart
├── SECURITY.md              # Public vulnerability reporting policy
├── CONTRIBUTING.md          # Engineering workflow and PR guidelines
├── CHANGELOG.md             # Release version history
└── .gitignore
```

---

## 🚀 Getting Started

### Prerequisites

- Node.js 20+
- FFmpeg 6.0+ with libass on PATH
- Supabase Project & Backblaze B2 Bucket

### 1. Clone & Install

```bash
git clone https://github.com/ashishlabs-23/Excerpt.git
cd Excerpt
npm install
```

### 2. Verify Pipeline & Tests

```bash
# Run pure clipping-core unit tests
npm run test:core

# Run API & subsystem tests
npm run test:api

# Run P6 framing benchmark
npx tsx apps/api/scripts/benchmark_p6_framing.ts
```

---

## 📄 License

Private repository — all rights reserved © 2026 Ashish Labs.
