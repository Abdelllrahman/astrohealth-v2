<div align="center">

<img src="docs/assets/banner.svg" alt="ASTROHEALTH — Orbital Crew Health Monitoring" width="100%">

# ASTROHEALTH
### Orbital Crew Health Monitoring & Medical Operations Platform

**A mission-control experience for astronaut telemetry, AI-assisted health assessment, and medical incident review.**

![Status](https://img.shields.io/badge/status-demonstration-00c7d9)
![Frontend](https://img.shields.io/badge/frontend-web%20dashboard-0b84c6)
![Automation](https://img.shields.io/badge/automation-n8n-ff6d5a)
![License](https://img.shields.io/badge/license-MIT-blue)

</div>

---

## Overview

ASTROHEALTH is an astronaut health-monitoring and medical-operations prototype that connects crew telemetry, health-intelligence analysis, AI-assisted explanations, and medical incident workflows in one mission-control experience.

The platform demonstrates how incoming health data can be processed, presented to astronauts and medical officers, and routed into review and escalation workflows. The interface gallery below uses the **current blue/dark UI screenshots** included in this repository.

## Interface Gallery

### 01 — Mission Login

The mission entry screen introduces the ASTROHEALTH experience and provides the astronaut account access point.

![ASTROHEALTH Mission Login](screenshots/01-login.png)

### 02 — Workspace Selection

The workspace screen separates the available mission workspaces and helps users enter the appropriate operational environment.

![ASTROHEALTH Workspace Selection](screenshots/02-workspace-selection.png)

### 03 — Medical Officer Dashboard

The medical officer console brings crew selection, system status, astronaut monitoring, and medical operations into one dashboard.

![Medical Officer Dashboard](screenshots/03-medical-officer-dashboard.png)

### 04 — Astronaut Dashboard

The astronaut-facing dashboard presents the selected crew member's health snapshot, vital-sign indicators, and available trend visualizations.

![Astronaut Dashboard](screenshots/04-astronaut-dashboard.png)

### 05 — Medical Engine Analysis

The analysis view surfaces the engine's current assessment, anomaly information, contributing factors, and health-trend context for human review.

![Medical Engine Analysis](screenshots/05-medical-engine-analysis.png)

### 06 — AI Health Assistant

The AI assistant answers questions within the authorized astronaut context and presents structured, evidence-oriented explanations. It is an optional explanation layer, not a diagnostic system.

![AI Health Assistant](screenshots/06-ai-health-assistant.png)

### 07 — Medical Incident Review

The incident interface displays review priority, engine-event state, medical-review status, escalation information, and acknowledgement actions.

![Medical Incident Review](screenshots/07-incident-review.png)

---

## Core Capabilities

- **Crew health monitoring:** astronaut profiles and available vital-sign telemetry.
- **Medical operations dashboard:** consolidated crew monitoring, historical context, and incident review.
- **Health-intelligence analysis:** engine-generated status, anomaly findings, and trend context.
- **AI-assisted health explanations:** question answering grounded in retrieved health reports and review events.
- **Incident workflow:** review status, acknowledgement, and escalation visibility.
- **Telemetry freshness indicators:** visibility into stale or delayed telemetry so users do not mistake old readings for live data.

## Automation & Workflow Layer

ASTROHEALTH includes n8n workflow automation for health-alert orchestration, AI-assisted health support, incident review and acknowledgement, and escalation follow-up. The workflow exports and supporting assets are maintained in the repository.

## Architecture

At a high level, ASTROHEALTH connects these layers:

```mermaid
flowchart TD
    A[Astro / Crew Telemetry] --> B[Application Backend]
    B --> C[Medical Officer Dashboard]
    B --> D[Astronaut Dashboard]
    B --> E[Health Intelligence Engine]
    E --> F[Risk & Anomaly Assessment]
    B --> G[n8n Automation Workflows]
    G --> H[Alerts, Review & Escalation]
    H --> C
    C --> I[AI Health Assistant]
    I --> E
```

## Important Demo & Safety Notes

ASTROHEALTH is a **research and software demonstration prototype**, not a medical device. Data shown in the project may be synthetic, simulated, delayed, or stale. Always inspect the relevant timestamps and data-quality indicators. AI-generated explanations are not diagnoses and must not replace qualified medical judgement or authorized medical review.

## Repository Contents

- `frontend/` — web application and dashboard interface.
- `astronaut-health-intelligence/` — health-intelligence engine, API, evaluation assets, and documentation.
- `docs/` — architecture and project documentation.
- `docs/assets/` — project banner, architecture visual, and workflow assets.
- `screenshots/` — the seven current interface screenshots used in this README.
- `*.json` — exported n8n workflow definitions.

Refer to the README files inside individual folders for setup and implementation details.

## License

This project is distributed under the MIT License. See [`LICENSE`](LICENSE) for details.

---

## 2026 NASA Space Apps Challenge: results, demo video, and NASA design basis

ASTROHEALTH was built by **Team AutoFlow** for the 2026 NASA Space Apps Challenge, challenge *"Create Health Monitoring Software for Astronauts on Space Missions"*. It turns five vital-sign streams from an astronaut into reviewable medical events for a medical officer: a personal baseline per astronaut, data-quality rejection, three detectors behind a persistence rule, one event per incident, dashboards for the crew and the medical officer, and n8n escalation.

**Demo video (56 seconds):** [ASTROHEALTH walkthrough](https://drive.google.com/file/d/1yMiHQ0oForQpbjQqSn-xRShh8mUohyBs/view?usp=sharing). A 56-second walkthrough of the working build: the workspace chooser, an astronaut dashboard with live vitals and the engine's assessment, and the medical officer console reviewing an open incident.

**Live application:** [astrohealth-kappa.vercel.app](https://astrohealth-kappa.vercel.app). Sign in as `admin` with password `123456`, the repository's default demo password ([`docs/SECURITY.md`](docs/SECURITY.md)).

### Results on the frozen blind split

`ASTRO_05-07` were generated after the design was frozen (new seeds, positions and magnitudes; one weak-event astronaut and one pure control) and then run once, with nothing tuned afterwards. Calibration used the first 48 hours; evaluation covered the remaining ~5 days.

| Method | Row precision | Row recall | Event recall | Median latency (min) |
|---|---|---|---|---|
| statistical z-score | 0.657 | 0.924 | 4/4 | 50 |
| Isolation Forest alone | 0.774 | 0.876 | 4/4 | 35 |
| trend detector | 0.931 | 0.931 | 4/4 | 55 |
| hybrid (union of detectors) | 0.563 | 0.952 | 4/4 | 35 |
| hybrid, alert-gated | 0.919 | 0.945 | 4/4 | 55 |

Review-level false alarms on the same split: 11 events over 15.0 astronaut-days, 0.733 per astronaut-day. Data quality: 16 of 23 injected corrupted rows detected (row recall 0.696), no false corrupt rows. Restricted sleep nights: 3 of 3 flagged. Row-level numbers leave out a grey zone (the early drift ramp before 25% build-up and the hour after an event) so that early detection is not punished.

Full tables, the inspected and development splits, and the caveats: [`astronaut-health-intelligence/outputs/evaluation_report.md`](astronaut-health-intelligence/outputs/evaluation_report.md).

### Ablation: what the baseline design bought

All 7 astronauts pooled, hybrid detector:

| Configuration | HR sigma (bpm, mean) | Event recall | Review-level false alarms | per astronaut-day | during planned exercise |
|---|---|---|---|---|---|
| flat baseline, no context | 5.46 | 9/10 | 35 | 1.0 | 32 |
| + circadian / sleep baseline | 1.76 | 10/10 | 43 | 1.229 | 32 |
| + exercise context (final) | 1.76 | 10/10 | 15 | 0.429 | 0 |

The time-of-day and sleep-aware baseline cut heart-rate residuals from 5.46 to 1.76 bpm and recovered the missed event, but on its own it raised review-level false alarms from 35 to 43, because a tighter normal band makes planned exercise look abnormal. Treating planned exercise as context brought that to 15, with none during exercise. The two changes only work together.

### NASA data and resources

The design basis is public NASA documents and the published literature they point to. Per-indicator mapping and source status: [`docs/RESEARCH.md`](docs/RESEARCH.md). Evidence table with limitations: [`docs/SCIENTIFIC_FOUNDATION.md`](docs/SCIENTIFIC_FOUNDATION.md).

- NASA Human Research Program risk page, *Risk of Cardiovascular Adaptations Contributing to Adverse Mission Performance and Health Outcomes*.
- NASA Human Research Program risk page, *Risk of Performance Decrements and Adverse Health Outcomes Resulting from Sleep Loss, Circadian Desynchronization, and Work Overload*.
- NASA HRP evidence report for that sleep and circadian risk (NTRS 20160003864).
- *Fatigue-Related Countermeasures for Long-Duration Exploration Missions* (NTRS 20140003280).

No NASA data was ingested. The telemetry in this repository is synthetic, produced by the project's own simulator (`engine/generator.py`), because continuous per-astronaut vital-sign time series are not openly available: the project's research notes record that no public astronaut time-series dataset mapped to these fields was found ([`docs/SCIENTIFIC_FOUNDATION.md`](docs/SCIENTIFIC_FOUNDATION.md) section 6), and the public literature reports group-level results from small samples rather than per-reading streams.

**What the blind split proves, and what it does not.** It shows the engine behaves as designed on data it was never tuned against: 4/4 injected events detected and 0.73 review-level false alarms per astronaut-day. It is not clinical validation. The data and the detector were written by the same team, and nothing here has been evaluated on real astronaut data, on microgravity-specific physiology, or over months of sensor drift.
