---
status: current
owner: platform
last_reviewed: 2026-09-17
---

# Architecture Decision Records (ADR)

This directory documents the foundational architectural decisions made in the Excerpt engineering platform.

---

## 🏛️ ADR Index

| ADR ID | Title | Status | Date |
| :--- | :--- | :--- | :--- |
| [`ADR-001`](./ADR-001-Retained-Worker-Queue-Architecture.md) | Retained Worker & Queue Architecture | **ACCEPTED** | 2026-09-10 |
| [`ADR-002`](./ADR-002-Supabase-Persistence-and-State-Coordination.md) | Supabase Persistence & State Coordination | **ACCEPTED** | 2026-08-20 |
| [`ADR-003`](./ADR-003-Content-Addressed-Sources-and-Artifacts.md) | Content-Addressed Sources & Artifacts | **ACCEPTED** | 2026-08-25 |
| [`ADR-004`](./ADR-004-Deterministic-Core-vs-Agentic-Control.md) | Deterministic Execution vs Probabilistic Decisions | **ACCEPTED** | 2026-09-05 |
| [`ADR-005`](./ADR-005-Feasible-Crop-Region-and-Camera-Mode-Arbitration.md) | Feasible Crop Region & Camera Mode Arbitration | **ACCEPTED** | 2026-09-16 |

> **Note**: References to `ADR-006`, `ADR-007`, and `ADR-008` in `AI_CONTEXT_MEMORY.md` correspond to historical V5/V6 architectural evaluation specifications rather than standalone numbered ADR files in this directory.

---

## Standard Template

Each ADR contains:
- **Title**: Descriptive name prefixed with `ADR-XXX`.
- **Status**: `PROPOSED` | `ACCEPTED` | `DEPRECATED` | `SUPERSEDED`.
- **Context**: The problem, constraints, and baseline evidence.
- **Decision**: The clear, unambiguous technical direction chosen.
- **Alternatives Considered**: Other viable paths and why they were rejected.
- **Consequences**: Positive, neutral, and negative operational impacts.
