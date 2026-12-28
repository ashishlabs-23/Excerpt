---
status: active
owner: qa
last_reviewed: 2026-12-28
---

# Opus 4 Parity+ & Localhost E2E — QA Test Matrix & Verification Plan

This document defines the deterministic Quality Assurance (QA) matrix for the **Opus 4 Parity+** milestone across four requirement tracks (`R1`–`R4`), following the Excerpt 5-tier QA Test Pyramid (`Unit -> Domain/Filter -> API Contract -> Integration -> Localhost E2E`).

---

## 1. Scope & Architectural Boundaries

| Track | Feature | Key Invariants & Boundaries |
|---|---|---|
| **R1** | Opt-in Voice Denoise (`afftdn`) | Strictly opt-in (`enableVoiceDenoise === true`). Default renders omit `afftdn` and preserve `highpass=f=80` + `loudnorm=I=-16:TP=-1.5:LRA=11:linear=false`. L5 `render_cache` lookup & write are bypassed when `enableVoiceDenoise === true`. |
| **R2** | NLE Export (`GET /api/video/clips/:clipId/xml`, FCPXML 1.9) | Valid FCPXML 1.9 XML declaration + `<!DOCTYPE fcpxml>`. Case A (`source_video_url`) uses `±30s` handles clamped to `[0, sourceDurationSec]`; Case B (signed rendered URL or safe placeholder `clip-<safeId>.mp4`) aligns `asset` and `asset-clip` at `0s`. Never leaks raw disk paths (`G:\...`, `/tmp/...`) or unsigned storage keys. |
| **R3** | Recipes Presets (`excerpt_recipes_v1`) | **Client-Side Boundary Note**: The 3 audio/safety switches (`enableMicroSfx`, `enableVoiceDenoise`, `censorProfanity`) and `Recipes` presets are client-side template state inside `apps/web/src/components/EditorSidebar.tsx` (`localStorage` key `excerpt_recipes_v1`); they preserve existing `ExportOptions`, `apps/web/src/app/editor/page.tsx`, and backend `/export-clip` / `/rerender` payloads unchanged. |
| **R4** | Automated Verification & Localhost E2E | Workspace typecheck/lint, Core + API + Web Jest suites, 1s FFmpeg `afftdn` + `loudnorm` smoke, Windows cross-drive `C:\Excerpt_Cache` Next.js 14 sync verification, and live localhost E2E against `https://youtu.be/vZTyu9yW6-E?si=1A9ZY-6i2_ozrBLY`. |

---

## 2. QA Test Matrix

### R1 — Opt-In Voice Denoise (`afftdn`)

| ID | Tier | Target Area | Test Scenario | Input / Action | Expected Result | Verification Command / Status |
|---|---|---|---|---|---|---|
| `R1-01` | Unit | `videoProcessor.ts` | Default filter chain omits `afftdn` | `buildSinglePassAudioFilterParts({ effectiveDuration: 20 })` and `enableVoiceDenoise: false` | Returns `['asetpts=PTS-STARTPTS', 'aresample=async=1', 'highpass=f=80', 'afade=t=in:st=0:d=0.035:curve=hsin', 'afade=t=out:st=19.965:d=0.035:curve=hsin', 'loudnorm=I=-16:TP=-1.5:LRA=11:linear=false']`; `'afftdn'` absent | `node tools/jest.js --config apps/api/jest.config.js --testPathPatterns=voiceDenoise` |
| `R1-02` | Unit | `videoProcessor.ts` | Opt-in filter insertion order | `buildSinglePassAudioFilterParts({ enableVoiceDenoise: true, effectiveDuration: 20 })` | Inserts `'afftdn=nr=12:nf=-40:tn=1'` immediately after `'highpass=f=80'` and before `afade`/`loudnorm` | `node tools/jest.js --config apps/api/jest.config.js --testPathPatterns=voiceDenoise` |
| `R1-03` | Unit | `videoProcessor.ts` | `aselect` ordering with `afftdn` | `buildSinglePassAudioFilterParts({ enableVoiceDenoise: true, selectCond: 'between(t,0,5)+between(t,7,15)', effectiveDuration: 13 })` | `'afftdn=nr=12:nf=-40:tn=1'` precedes `"aselect='...',asetpts=N/SR/TB"` | `node tools/jest.js --config apps/api/jest.config.js --testPathPatterns=voiceDenoise` |
| `R1-04` | Integration | `renderWorker.ts` | Denoise forwarding & L5 `render_cache` bypass | `processRenderJob` with `payload.enableVoiceDenoise: true` vs omitted | `true` forwards `enableVoiceDenoise: true` and skips both `getRenderCache` & `setRenderCache`; omitted forwards `false` and uses `render_cache` | `node tools/jest.js --config apps/api/jest.config.js --testPathPatterns=voiceDenoise` |
| `R1-05` | Domain / Media | FFmpeg CLI | 1s `afftdn` + `loudnorm` smoke test | `ffmpeg -y -f lavfi -i sine=frequency=440:duration=1 -af "highpass=f=80,afftdn=nr=12:nf=-40:tn=1,loudnorm=I=-16:TP=-1.5:LRA=11:linear=false" "$env:TEMP\excerpt_afftdn.wav"` | Exit code `0`; `ffprobe` reports duration `1.000000` | **PASS** (exit `0`, `ffprobe` `1.000000`) |

### R2 — FCPXML 1.9 NLE Export

| ID | Tier | Target Area | Test Scenario | Input / Action | Expected Result | Verification Command / Status |
|---|---|---|---|---|---|---|
| `R2-01` | Unit | `fcpxmlExport.ts` | XML escaping, control chars, non-chars & unpaired surrogates | `escapeXml('Clip <1> & "2" \'3\'\x00\x07\x7F\nOK')` and `U+FFFE`/`U+FFFF`/unpaired surrogate emoji truncation | Returns `'Clip &lt;1&gt; &amp; &quot;2&quot; &apos;3&apos;\nOK'`; strips invalid XML 1.0 control chars, `U+FFFE`/`U+FFFF` non-characters, and unpaired UTF-16 surrogates while preserving valid emoji/Unicode | `node tools/jest.js --config apps/api/jest.config.js --testPathPatterns=fcpxmlExport` (**26/26 PASS**) |
| `R2-02` | Unit | `fcpxmlExport.ts` | Rational 30fps time & duration clamping | `formatFcpxmlTime(0 / 1 / 45.5)` and `formatFcpxmlDuration(0.005)` | `0s`, `3000/3000s`, `136500/3000s`; positive sub-frame duration clamps up to `100/3000s` | `node tools/jest.js --config apps/api/jest.config.js --testPathPatterns=fcpxmlExport` |
| `R2-03` | Unit | `fcpxmlExport.ts` | `±30s` handles, `0s` / `sourceDurationSec` clamping, invalid range throws | `computeFcpxmlHandles(45, 75, 200)`, `(10, 95, 100)`, `(50, 140, 120)`, `(40, 20)` | `[15, 105]` (90s), `[0, 100]` (100s), `[20, 120]` (100s); invalid/inverted/NaN throws `'Invalid clip time range'` | `node tools/jest.js --config apps/api/jest.config.js --testPathPatterns=fcpxmlExport` |
| `R2-04` | Unit | `fcpxmlExport.ts` | Case A source media vs Case B rendered/placeholder alignment | `buildFcpxml19` with `isSourceMedia: true` + `https://...` vs `isSourceMedia: false` or disk path `G:\...` | Case A emits `handleStartSec`/`handleDurationSec` on `<asset>` and `clipStartSec` on `<asset-clip>`; Case B aligns both at `0s`; raw disk paths never appear (`clip-<safeId>.mp4`) | `node tools/jest.js --config apps/api/jest.config.js --testPathPatterns=fcpxmlExport` |
| `R2-05` | Unit | `fcpxmlExport.ts` | Aspect ratio dimensions & 64-char `safeId` cap | `aspectRatio: '16:9'` / `'1920-1080'` vs `'9:16'`; `clipId` > 80 unsafe chars | `1920x1080` vs `1080x1920`; filename `clip-<64 safe chars>.fcpxml` | `node tools/jest.js --config apps/api/jest.config.js --testPathPatterns=fcpxmlExport` |
| `R2-06` | API | `routes/video.ts` | `GET /api/video/clips/:clipId/xml` auth, errors, Firestore `startMs`/`endMs`, headers, non-char titles | Express router requests: missing clip, non-owner in `production`, inverted range, Firestore `startMs`/`endMs`, local path fallback, `U+FFFE`/`U+FFFF` in title | `404`, `403`, `400`, `200` with `Content-Type: application/xml; charset=utf-8`, `Content-Disposition: attachment; filename="clip-...fcpxml"`, safe `src`, stripped XML 1.0 non-chars | `node tools/jest.js --config apps/api/jest.config.js --testPathPatterns=fcpxmlExport` (**26/26 PASS**) |

### R3 — Recipes Presets (`excerpt_recipes_v1`)

| ID | Tier | Target Area | Test Scenario | Input / Action | Expected Result | Verification Command / Status |
|---|---|---|---|---|---|---|
| `R3-01` | Unit | `EditorSidebar.tsx` | SSR rendering without `window.localStorage` | `ReactDOMServer.renderToString(<EditorSidebar ... />)` | Renders `Micro SFX`, `Voice Denoise (afftdn)`, `Censor Profanity`, `Recipes`, `Save Recipe`, `aria-label="Recipe name"` without throwing | `node tools/jest.js --config apps/web/jest.config.js` |
| `R3-02` | Unit | `EditorSidebar.tsx` | Storage key & 7-field recipe normalization | `RECIPES_STORAGE_KEY`, `normalizeRecipe` with `'9:16'`, `'16:9'`, `'fit_blur'`, `'hormozi'` | `RECIPES_STORAGE_KEY === 'excerpt_recipes_v1'`; maps `'9:16'` -> `'1080-1920'`, `'16:9'` -> `'1920-1080'`, `'fit_blur'` -> `'ambient_blur'`, case-insensitive caption theme | `node tools/jest.js --config apps/web/jest.config.js` |
| `R3-03` | Unit | `EditorSidebar.tsx` | Save, overwrite-by-name, empty-name rejection & delete | `saveRecipeToStorage`, `loadRecipesFromStorage`, `deleteRecipeFromStorage` | Overwrites case-insensitively by trimmed name; ignores empty/whitespace names; deletes matching entry | `node tools/jest.js --config apps/web/jest.config.js` |
| `R3-04` | Unit | `EditorSidebar.tsx` | Storage resilience (`SecurityError`, `QuotaExceededError`, malformed JSON) | Throwing `Storage` mock & corrupt JSON string | Never throws; returns `[]` on invalid JSON/unavailable storage | `node tools/jest.js --config apps/web/jest.config.js` |
| `R3-05` | Boundary | `EditorSidebar.tsx` | Client-side state boundary | Inspect props & `ExportOptions` | `enableMicroSfx`, `enableVoiceDenoise`, `censorProfanity` are optional client-side state props; `ExportOptions` and `editor/page.tsx` unchanged | Verified in `EditorSidebar.tsx` & `EditorSidebarRecipes.test.tsx` |

### R4 — Build, Cross-Drive Next.js 14 Cache & Live Localhost E2E

| ID | Tier | Target Area | Test Scenario | Input / Action | Expected Result | Status / Evidence (Gate 1 / M4) |
|---|---|---|---|---|---|---|
| `R4-01` | Build | Monorepo Typecheck & Lint | Static type safety across workspace | `npm run typecheck`, `npm run lint --workspace=apps/web`, and `C:\Excerpt_Cache\node_modules\.bin\tsc.cmd --noEmit` in `C:\Excerpt_Cache\web` | Exit code `0`, zero TS/lint errors | **PASS (with cache note)**: `npm run typecheck` exit `0`; `C:\Excerpt_Cache\web` strict `tsc --noEmit` exit `0` (`npm run lint --workspace=apps/web` & `tsc` on `G:` fail with `'tsc' is not recognized` / `TS2307` because `node_modules` live in `C:\Excerpt_Cache`) |
| `R4-02` | Unit | `packages/clipping-core` | Core package regression suite | `node tools/jest.js --config packages/clipping-core/jest.config.js` | All suites pass | **PASS**: 23/23 suites, 195/195 tests passed (43.3s) |
| `R4-03` | Unit | `apps/api` | Targeted API Jest suites (existing + `fcpxmlExport` + `voiceDenoise`) | `node tools/jest.js --config apps/api/jest.config.js --testPathPatterns="kineticCaptionGenerator\|p0IntegrationRegression\|aiServiceRerank\|pipelineStages\|cpuParityFixes\|VoiceoverService\|VoiceoverPlan\|AudioPeakDetector\|infrastructure/RenderFanIn\|fcpxmlExport\|voiceDenoise" --silent` | All suites pass | **PASS**: 11/11 suites, 91/91 tests passed (79.2s; `fcpxmlExport.test.ts` 26/26 incl. XML 1.0 non-char & unpaired-surrogate regression tests) |
| `R4-04` | Unit | `apps/web` | Web Jest suite (`EditorSidebarInnovations` + `EditorSidebarRecipes` + existing) | `node tools/jest.js --config apps/web/jest.config.js` | All suites pass | **PASS**: 7/7 suites, 40/40 tests passed (30.1s) |
| `R4-05` | Infra | Windows Cross-Drive Cache (`G:` vs `C:\Excerpt_Cache`) | Sync `packages/clipping-core` & `apps/web` and start Next.js 14 dev server | `robocopy` to `C:\Excerpt_Cache\packages\clipping-core` (code `0`) & `C:\Excerpt_Cache\web` (code `3`); launch Next.js from `G:` vs `C:\Excerpt_Cache\web` on `:3000` | Avoids Windows `G:` vs `C:` webpack cross-drive resolution errors; `http://localhost:3000` returns HTTP 200 | **PASS (Mitigation Verified)**: Direct `G:` launch returned `HTTP 500` (`ENOENT: ...\apps\web\.next\fallback-build-manifest.json`); `C:\Excerpt_Cache\web` launch returned `HTTP 200` cleanly |
| `R4-06` | E2E | Live Localhost Pipeline | Submit `https://youtu.be/vZTyu9yW6-E?si=1A9ZY-6i2_ozrBLY` on `localhost:3000` -> `localhost:8010` | Headless Chromium CDP typed URL on `/dashboard`, clicked `Generate Clips`, polled `POST /api/video/generate-clips` -> `HTTP 202` (`jobId: 63e500bb-623c-4cf2-b2a1-700326806027`), monitored `VideoWorker` | Job reaches `completed`; generated clips play cleanly with synced captions and valid framing | **BLOCKED (External Env)**: `android_creator` downloaded source (`184.28 MB`, `1920x1080`, `492.51s`) & uploaded to B2, `ffmpeg` extracted audio (`3.71 MB`), then `Groq Whisper` returned **HTTP 401 `expired_api_key`** across Attempts 2–3 (`[TRANSCRIPTION_HARD_FAIL]`); also `unified_crop_planner.py` hit `ModuleNotFoundError: No module named 'cv2'` |
| `R4-07` | E2E | Live NLE XML Export | Call `GET /api/video/clips/:clipId/xml` against running `:8010` API | Live HTTP request (`GET /api/video/clips/nonexistent-qa-clip/xml`) + unit/router contract suite (`fcpxmlExport.test.ts`) | `HTTP 200` for generated clip; `404` for missing clip | **PARTIAL (Env-Blocked for live clip / PASS for route & 404)**: Live `:8010` returned `HTTP 404 {"error":"Clip not found"}`; full `200`/`400`/`403`/`404` FCPXML 1.9 contract verified in `fcpxmlExport.test.ts` (26/26 tests); no live clips produced due to `R4-06` expired Groq key |
| `R4-08` | E2E | Live Web Recipes UI | Save, reload, apply, and delete a Recipe in Clip Studio (`localhost:3000/editor`) | Headless Chromium CDP toggled all 3 switches ON, saved `'Localhost QA Recipe'`, reloaded `/editor`, verified defaults `["false","false","false"]`, clicked `Apply` -> `["true","true","true"]`, clicked `Delete` -> `'[]'` | Recipe persists in `localStorage['excerpt_recipes_v1']` across reload and restores all 7 fields on Apply with zero console/page errors | **PASS**: Saved all 7 fields to `excerpt_recipes_v1`, persisted across reload, `Apply` restored all 3 switches (`true`), `Delete` cleared storage (`[]`), `consoleErrors: []`, `pageErrors: []` |

---

## 3. Execution Log (Final Gate 1 / Milestone 4 — 2026-12-28)

- **Workspace Typecheck & Web Strict Typecheck**:
  - `npm run typecheck`: **PASS** (exit `0`).
  - `npm run lint --workspace=apps/web` / `node tools/tsc.js --noEmit -p apps/web/tsconfig.json` on `G:`: fails (`'tsc' is not recognized` / `TS2307`) because `node_modules` live in `C:\Excerpt_Cache\node_modules` rather than `G:`.
  - `C:\Excerpt_Cache\node_modules\.bin\tsc.cmd --noEmit` in `C:\Excerpt_Cache\web` (after `robocopy` sync `0,3`): **PASS** (exit `0`, zero errors).
- **Automated Jest Suites (Final Tree incl. `escapeXml` XML 1.0 Non-Char & Unpaired-Surrogate Fix)**:
  - `packages/clipping-core`: **23/23 suites, 195/195 tests passed** (`43.305s`).
  - `apps/api` (11 targeted suites incl. `fcpxmlExport.test.ts` **26/26** + `voiceDenoise.test.ts` **5/5**): **11/11 suites, 91/91 tests passed** (`79.224s`).
  - `apps/web` (incl. `EditorSidebarRecipes.test.tsx` **9/9** + `EditorSidebarInnovations.test.tsx`): **7/7 suites, 40/40 tests passed** (`30.064s`).
- **FFmpeg `afftdn` + `loudnorm` 1s Smoke**:
  - `ffmpeg` exit `0`; `ffprobe` duration = `1.000000` (temp `.wav` deleted).
- **Windows Cross-Drive Next.js 14 Verification (`G:` vs `C:\Excerpt_Cache`)**:
  - Direct launch from `G:\My Drive\Projects\Ashishlabs\Excerpt\apps\web` failed with `HTTP 500` (`ENOENT: no such file or directory, open '...\apps\web\.next\fallback-build-manifest.json'`).
  - Synced launch from `C:\Excerpt_Cache\web` served `HTTP 200` on `/dashboard` and `/editor` with zero browser console/page errors.
- **Additional Local Runtime Finding (`apps/api/src/index.ts` + `tools/tsx.js`)**:
  - When `index.ts` auto-spawned workers via `node tools/tsx.js <abs path with spaces>`, `tools/tsx.js` fell back to `npx.cmd tsx ...` with `shell: true` and split `G:\My Drive\...` at the space (`ERR_MODULE_NOT_FOUND: file:///G:/My`). Running API with `SPAWN_WORKERS=false` and launching `node tools\tsx.js apps\api\src\workers\videoWorker.ts` and `renderWorker.ts` via space-free relative paths started all workers cleanly.
- **Live Localhost E2E (`https://youtu.be/vZTyu9yW6-E?si=1A9ZY-6i2_ozrBLY`)**:
  - Browser submission via headless Chromium CDP succeeded: `POST /api/video/generate-clips` returned `HTTP 202` (`jobId: 63e500bb-623c-4cf2-b2a1-700326806027`).
  - Download succeeded via `android_creator` (`184.28 MB`, `1920x1080`, `492.51s`, `av1/opus`), uploaded to Backblaze B2 (`sources/6becccdbe9dd37dee197cdaa5fd73f5547431f12579ad5ffab6d576cd385e794/source.mp4`), and `ffmpeg` extracted `3.71 MB` audio.
  - **External Environment Blocker**: `Groq Whisper` (`whisper-large-v3-turbo`) returned **HTTP 401 `expired_api_key`** (`WHISPER_HTTP_ERROR`), causing Attempts 2 & 3 to abort at `[TRANSCRIPTION_HARD_FAIL]` (also `unified_crop_planner.py` failed non-fatally with `ModuleNotFoundError: No module named 'cv2'`). Consequently, `0` clips were rendered in the live run (`ffprobe` on live generated clip and live `200` FCPXML clip export could not execute against a live output clip).
  - Browser UI verification on `http://localhost:3000/editor` **PASSED** (`Recipes` save/persist/apply/delete on `localStorage['excerpt_recipes_v1']`, zero console/page errors), and live `GET http://127.0.0.1:8010/api/video/clips/nonexistent-qa-clip/xml` returned `HTTP 404 {"error":"Clip not found"}`.
