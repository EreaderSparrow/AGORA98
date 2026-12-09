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
- **Mandatory Post-Edit Dual-Window Restart (macOS + Android):** After **every code modification**, force-close and reopen **both** the native macOS NT98 app window and the Android test window (`io.nt98.console`) so the user can immediately test the latest changes live:
  1. **Native macOS App Window:** Force-close any running `NT98` / `nt98-console` / stale `1420` dev processes (`pkill -9 -x NT98 || true; pkill -9 -x nt98-console || true; lsof -ti:1420 | xargs kill -9 2>/dev/null || true`), then launch the fresh native macOS app window (`npm run tauri dev`, or freshly built `NT98.app` when verifying release bundles).
  2. **Android Test Window (`medium_phone` AVD / `adb` device):** Ensure the Android toolchain env is exported (`JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home`, `ANDROID_HOME=/Users/tarik/Library/Android/sdk`, `ANDROID_SDK_ROOT=$ANDROID_HOME`, `NDK_HOME=$ANDROID_HOME/ndk/27.2.12479018`), start the `medium_phone` emulator via `android emulator start medium_phone` if no Android device is online, force-stop `io.nt98.console` (`adb -s <serial> shell am force-stop io.nt98.console`), build the arm64 debug APK (`npx tauri android build --apk --debug --target aarch64`), install (`adb -s <serial> install -r -d ...`, or `adb -s <serial> uninstall io.nt98.console` first if `INSTALL_FAILED_UPDATE_INCOMPATIBLE` occurs), and launch (`adb -s <serial> shell am start -n io.nt98.console/.MainActivity`).
- Prefer **live local native testing** over redownloading installers; once changes are verified (or whenever cross-platform Windows/Android CI builds or a release update are needed), commit and push updates cleanly to GitHub so the repository and releases stay up to date.
