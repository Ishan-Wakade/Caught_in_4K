# Caught in 4K — v2 Upgrade Architecture & Operations Guide

The v2 upgrade (`feat/v2-upgrade`) strengthens the entire stack across vision recognition, deterministic municipal rules, real-time Postgres-backed manager analytics, browser live-guide telemetry, and per-store Docker deployment.

## 1. Vision & Classification Pipeline (`worker/`)

- **Pluggable Embedders (`recyclone_worker/embedders.py`)**: Swap between OpenAI CLIP (`clip:ViT-B/32`, `clip:ViT-L/14`), OpenCLIP (`openclip:<model>/<pretrained>`), SigLIP (`siglip:<hf_model_id>`), or weighted ensembles via `--embedder`.
- **Crop Quality Filtering & Multi-Scale Hand Scans (`recyclone_worker/crop_quality.py`)**: Scores Laplacian sharpness, exposure clipping, contrast, and resolution so blurry motion frames are down-weighted and sharper crops are prioritized for both CLIP voting and privacy-redacted LLM calls.
- **Prompt Ensembling & Gallery Fusion (`categories.py`, `items.py`)**: Multi-template text prompt ensembling + optional store reference gallery similarity fusion boost known-item accuracy without retraining.
- **Calibrated Temporal Voting & Hazard Safety (`guide_identify.py`)**: Applies exponential time decay (`DECAY_HALF_LIFE_S = 2.0`), top-margin calibration, and a hazard-first safety override (`HAZARD_OVERRIDE_P = 0.30`) so batteries, electronics, chemicals, and sharps never fall into an ordinary catalog bin.
- **Local Rules Engine (`rules_engine.py`)**: Deterministic municipal rule resolution (starting with `worker/rules/cambridge-ma-2022.bins.json`) resolves common items and hazards locally before invoking external APIs.
- **Zero-Cost Benchmark Suite (`worker/scripts/benchmark_pipeline.py`)**: Reproducible deterministic ablation scorecard comparing baseline voting against quality-weighted, calibrated, hazard-safe voting.

## 2. Real Postgres Dashboard & Worker Ingestion (`apps/web/`)

- **Worker Ingestion & Heartbeats**: `POST /api/dashboard/announcements` (idempotent, bearer-authenticated via `WORKER_INGEST_TOKEN`) and `POST /api/dashboard/heartbeat` persist real store events and camera telemetry to PostgreSQL (`dashboard_sites`, `dashboard_cameras`, `dashboard_announcements`, `dashboard_catalog_items`) and automatically enqueue unrecognized `new_item` sightings for manager review.
- **Live Streaming & Analytics APIs**:
  - `GET /api/dashboard/summary` — total guided items, diversion rate, fallback rate, avg confidence, P95 latency, stacked time-series, and top items.
  - `GET /api/dashboard/bins` — site-by-site bin breakdown and confidence metrics.
  - `GET /api/dashboard/sites` — online/degraded/offline camera health derived from live worker heartbeats.
  - `GET /api/dashboard/announcements` — searchable, paginated announcement log with safe CSV export (`format=csv`).
  - `GET /api/dashboard/stream` — Server-Sent Events (SSE) live push stream.
  - `POST/PATCH/DELETE /api/dashboard/catalog` & `POST /api/dashboard/proposed/bulk` — manager-authenticated (`MANAGER_API_TOKEN`) catalog CRUD and bulk item approval/rejection.
- **Zero-Config Local Mode**: When `DATABASE_URL` is unset, read endpoints transparently serve deterministic `sample_fallback` data (`mode: "sample_fallback"`) while clearly flagging demo mode in the UI.

## 3. Browser Live Guide & Store Container Packaging

- **Browser Telemetry HUD (`GuideCamera.tsx`, `useBrowserGuide.ts`)**: Collapsible live FPS, pose latency, face-redaction privacy guard status, and recent announcement history.
- **Docker Store Stack (`Dockerfile.web`, `Dockerfile.worker`, `docker-compose.yml`)**: Run Postgres + the Next.js dashboard locally with `docker compose up --build web`, or include the edge store worker with `--profile store`.
