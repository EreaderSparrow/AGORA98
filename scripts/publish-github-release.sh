#!/usr/bin/env bash
set -euo pipefail

# NT98 GitHub Repository & Release Publisher
# Usage:
#   ./scripts/publish-github-release.sh [--dry-run] [--public|--private] [--repo <owner/name>] [--tag <tag>] [--skip-wait]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${ROOT_DIR}"

DRY_RUN=false
VISIBILITY="public"
REPO=""
TAG="v0.5.8"
SKIP_WAIT=false
RELEASE_TITLE="AGORA98 (NT98) v0.5.8 — Cross-Engine Mac<->Windows High-Motion Streaming, 120Hz ProMotion Unlock, GPU DXGI/ScreenCaptureKit & 12/12 Verified Presets"

usage() {
  cat <<'EOF'
Usage: scripts/publish-github-release.sh [OPTIONS]

Options:
  --dry-run             Print commands without modifying git or GitHub
  --public              Create repository as public (default)
  --private             Create repository as private
  --repo <owner/name>   Target GitHub repository (default: EreaderSparrow/AGORA98)
  --tag <tag>           Release tag (default: v0.5.8)
  --skip-wait           Do not wait for .github/workflows/release.yml completion
  -h, --help            Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    --public)
      VISIBILITY="public"
      shift
      ;;
    --private)
      VISIBILITY="private"
      shift
      ;;
    --repo)
      if [[ $# -lt 2 ]]; then
        echo "Error: --repo requires an <owner/name> argument." >&2
        exit 1
      fi
      REPO="$2"
      shift 2
      ;;
    --tag)
      if [[ $# -lt 2 ]]; then
        echo "Error: --tag requires a tag argument." >&2
        exit 1
      fi
      TAG="$2"
      RELEASE_TITLE="NT98 ${TAG} — Pitch-Black Zero-Trust E2EE Console"
      shift 2
      ;;
    --skip-wait)
      SKIP_WAIT=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown option '$1'" >&2
      usage >&2
      exit 1
      ;;
  esac
done

run_cmd() {
  if [[ "${DRY_RUN}" == "true" ]]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

if ! command -v gh >/dev/null 2>&1; then
  echo "Error: GitHub CLI ('gh') is not installed. Install from https://cli.github.com/" >&2
  exit 1
fi

if ! command -v git >/dev/null 2>&1; then
  echo "Error: 'git' is required." >&2
  exit 1
fi

if ! gh auth status >/dev/null 2>&1; then
  if [[ "${DRY_RUN}" == "true" ]]; then
    echo "Warning: gh is not authenticated (dry-run continuing; run 'gh auth login' before live publish)." >&2
    AUTH_USER="<authed-user>"
  else
    echo "GitHub CLI is not authenticated. Run: gh auth login" >&2
    exit 1
  fi
else
  AUTH_USER="$(gh api user --jq '.login')"
fi

if [[ -z "${REPO}" ]]; then
  REPO="EreaderSparrow/AGORA98"
fi

if [[ ! -f "RELEASE_NOTES.md" ]]; then
  echo "Error: RELEASE_NOTES.md not found in ${ROOT_DIR}" >&2
  exit 1
fi

echo "==> Target repository : ${REPO} (${VISIBILITY})"
echo "==> Release tag       : ${TAG}"
echo "==> Dry run           : ${DRY_RUN}"

# 1. Ensure local git repository, main branch, commit, and tag exist
if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  run_cmd git init -b main
else
  CURRENT_BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")"
  if [[ "${CURRENT_BRANCH}" != "main" ]] && ! git show-ref --verify --quiet refs/heads/main; then
    run_cmd git branch -M main
  fi
fi

if [[ "${DRY_RUN}" == "true" ]]; then
  echo "[dry-run] Ensure all tracked files are committed on 'main' and annotated tag '${TAG}' exists"
else
  git add -A
  if ! git diff --cached --quiet || ! git rev-parse --verify HEAD >/dev/null 2>&1; then
    git commit -m "Release ${TAG}: NT98 Pitch-Black Zero-Trust E2EE Console"
  fi
  if ! git rev-parse -q --verify "refs/tags/${TAG}" >/dev/null 2>&1; then
    git tag -a "${TAG}" -m "NT98 ${TAG}"
  fi
fi

# 2. Create GitHub repo if needed, configure origin, and push main + tag
REPO_EXISTS=false
if [[ "${AUTH_USER}" != "<authed-user>" ]] && gh repo view "${REPO}" >/dev/null 2>&1; then
  REPO_EXISTS=true
fi

if [[ "${REPO_EXISTS}" == "false" ]]; then
  run_cmd gh repo create "${REPO}" "--${VISIBILITY}" --source=. --remote=origin --push
else
  ORIGIN_URL="https://github.com/${REPO}.git"
  if git remote get-url origin >/dev/null 2>&1; then
    CURRENT_ORIGIN="$(git remote get-url origin)"
    if [[ "${CURRENT_ORIGIN}" != *"${REPO}"* ]]; then
      run_cmd git remote set-url origin "${ORIGIN_URL}"
    fi
  else
    run_cmd git remote add origin "${ORIGIN_URL}"
  fi
  run_cmd git push -u origin main
fi

run_cmd git push origin "${TAG}"

# 3. Collect local release-assets/* files matching current TAG version only (never upload stale prior versions)
TAG_VERSION="${TAG#v}"
shopt -s nullglob
ASSETS=()
for f in "release-assets/NT98_${TAG_VERSION}_"*; do
  if [[ -f "$f" ]]; then
    ASSETS+=("$f")
  fi
done
shopt -u nullglob

if [[ ${#ASSETS[@]} -gt 0 ]]; then
  echo "==> Local assets queued (${#ASSETS[@]}): ${ASSETS[*]}"
else
  echo "==> Local assets queued (0): (none)"
fi

# 4. Create or update GitHub Release
RELEASE_EXISTS=false
if [[ "${AUTH_USER}" != "<authed-user>" ]] && gh release view "${TAG}" --repo "${REPO}" >/dev/null 2>&1; then
  RELEASE_EXISTS=true
fi

if [[ "${RELEASE_EXISTS}" == "true" ]]; then
  run_cmd gh release edit "${TAG}" \
    --repo "${REPO}" \
    --title "${RELEASE_TITLE}" \
    --notes-file RELEASE_NOTES.md
  if [[ ${#ASSETS[@]} -gt 0 ]]; then
    run_cmd gh release upload "${TAG}" "${ASSETS[@]}" --repo "${REPO}" --clobber
  fi
else
  run_cmd gh release create "${TAG}" ${ASSETS[@]+"${ASSETS[@]}"} \
    --repo "${REPO}" \
    --title "${RELEASE_TITLE}" \
    --notes-file RELEASE_NOTES.md
fi

# 5. Wait for .github/workflows/release.yml to attach native multi-OS assets
if [[ "${SKIP_WAIT}" == "true" ]]; then
  echo "==> Skipping workflow wait (--skip-wait). Monitor manually with:"
  echo "    gh run list --repo ${REPO} --workflow release.yml"
else
  if [[ "${DRY_RUN}" == "true" ]]; then
    echo "[dry-run] Wait for .github/workflows/release.yml run on ${TAG} and execute: gh run watch <run-id> --repo ${REPO} --exit-status"
  else
    echo "==> Waiting for .github/workflows/release.yml run to register..."
    RUN_ID=""
    for _ in $(seq 1 15); do
      RUN_ID="$(gh run list \
        --repo "${REPO}" \
        --workflow release.yml \
        --limit 10 \
        --json databaseId,headBranch,status \
        --jq "map(select(.headBranch == \"${TAG}\" or .headBranch == \"main\")) | .[0].databaseId // empty")"
      if [[ -n "${RUN_ID}" ]]; then
        break
      fi
      sleep 2
    done

    if [[ -n "${RUN_ID}" ]]; then
      echo "==> Watching release workflow run #${RUN_ID}..."
      gh run watch "${RUN_ID}" --repo "${REPO}" --exit-status
    else
      echo "Warning: No release.yml run detected yet; check with: gh run list --repo ${REPO} --workflow release.yml" >&2
    fi
  fi
fi

# 6. Print final Release URL and full asset list
if [[ "${DRY_RUN}" == "true" ]]; then
  run_cmd gh release view "${TAG}" --repo "${REPO}"
else
  echo ""
  echo "==> Release published:"
  gh release view "${TAG}" --repo "${REPO}" --json url,assets --jq '"URL: " + .url + "\nAssets (" + (.assets | length | tostring) + "):\n" + (.assets | map("  - " + .name + " (" + (.size | tostring) + " bytes)") | join("\n"))'
fi
