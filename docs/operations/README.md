---
status: current
owner: platform
last_reviewed: 2026-09-17
---

# Excerpt Operations & Production Index

This directory contains the operational runbooks, retention specifications, and monitoring configurations for running Excerpt in production.

---

## 🛠️ Operations Specifications

| Document | Focus | Scope |
| :--- | :--- | :--- |
| [`RETENTION.md`](./RETENTION.md) | Storage Retention & Reconciliation | Frozen `RetentionService` contract, B2 version purge, TOCTOU safety |
| [`MONITORING.md`](./MONITORING.md) | Metrics & Probes | Winston structured logging, liveness/readiness probes, error alerts |
| [`RUNBOOKS.md`](./RUNBOOKS.md) | Incident Response Runbooks | Remediation for stalled jobs, disk saturation, and disaster recovery |
| [`VIBE_CODING_CHECKLIST.md`](./VIBE_CODING_CHECKLIST.md) | AI-Assisted Workflow Standards | 8-step spec-driven development, verification gates, safety checks |
