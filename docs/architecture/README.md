---
status: current
owner: platform
last_reviewed: 2026-09-17
---

# Excerpt Canonical Architecture Index

This directory contains the authoritative architecture specifications, execution baselines, and runtime model for Excerpt.

---

## 🏛️ Architecture Specifications

| Specification | Focus | Key Topics |
| :--- | :--- | :--- |
| [`SYSTEM_OVERVIEW.md`](file:///c:/Projects/Ashishlabs/Excerpt/docs/architecture/SYSTEM_OVERVIEW.md) | High-Level Architecture | Probabilistic vs Deterministic realms, monorepo layout, system boundaries |
| [`PIPELINE.md`](file:///c:/Projects/Ashishlabs/Excerpt/docs/architecture/PIPELINE.md) | Pipeline Execution Graph | Ingestion $\to$ Delivery stages, error handling, worker ownership |
| [`DATA_FLOW.md`](file:///c:/Projects/Ashishlabs/Excerpt/docs/architecture/DATA_FLOW.md) | Entity Transformations | Schema progressions, coordinate normalization invariant |
| [`RUNTIME_ARCHITECTURE.md`](file:///c:/Projects/Ashishlabs/Excerpt/docs/architecture/RUNTIME_ARCHITECTURE.md) | Process & Runtime Model | Worker lifecycles, SIGKILL watchdogs, real-time SSE sync, containers |
| [`STORAGE_ARCHITECTURE.md`](file:///c:/Projects/Ashishlabs/Excerpt/docs/architecture/STORAGE_ARCHITECTURE.md) | Storage & Object Topology | NVMe scratch, SHA256 content-addressing, Backblaze B2 layout |
| [`PRODUCT_TARGET_AND_INTENT.md`](file:///c:/Projects/Ashishlabs/Excerpt/docs/architecture/PRODUCT_TARGET_AND_INTENT.md) | Product Strategy & Intent | ClipProject abstraction, CompositionPlan, ClipBundle, PlatformProfile |
| [`UI_UX_DESIGN.md`](file:///c:/Projects/Ashishlabs/Excerpt/docs/architecture/UI_UX_DESIGN.md) | UI/UX & Web Studio Design | 9:16 layout specs, dark mode primitives, editor panel design |

---

> [!NOTE]
> Historical greenfield baselines and audits have been archived in [`docs/archive/historical/`](file:///c:/Projects/Ashishlabs/Excerpt/docs/archive/historical/).
