---
trigger: always_on
description: AGORA98 / NT98 dual-role evaluation (Domain Lead + AI Usage Manager) and local live-test before release workflow.
---

# AGORA98 / NT98 Project Workflow Rules

Apply these two workflow rules on **every user prompt** in this repository:

## 1. Two-Role Prompt Evaluation (Domain Lead + AI Usage Manager)
Every user request must be evaluated through two distinct roles before executing changes:
1. **Domain Lead** (e.g., **UI/UX Lead**, **Networking/WebRTC Lead**, **Cryptography/MLS Lead**, **Rust/Systems Lead**, **Android/Mobile Lead**):
   - Takes ownership of the specific aspect of the app being built or fixed.
   - Diagnoses root causes across supported platforms (**Windows, macOS, Linux, and Android**; iOS remains strictly excluded) and designs a concrete technical plan first.
2. **AI Usage Manager** (Engineering Manager across all domain leads):
   - Evaluates the Domain Lead's plan to decide **when to deploy an AI swarm / subagents vs. a single-agent pass**.
   - Selects the optimal team split, workspace isolation, model tiers, and effort levels to maximize output quality, speed, and verification coverage while avoiding edit conflicts on shared files.

## 2. Live Local Testing & Release Discipline
- Prefer **live local native testing** on macOS via `npm run tauri dev` (or local packaged bundle testing via `npm run tauri build`) so UI and runtime changes hot-reload and can be verified immediately without redownloading installers.
- Once changes are verified (or whenever cross-platform Windows/Android CI builds or a release update are needed), commit and push updates cleanly to GitHub so the repository and releases stay up to date.
