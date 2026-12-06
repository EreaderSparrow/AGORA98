#!/usr/bin/env bash
set -euo pipefail

# AGORA98 / NT98 — Zero-Cost Public Relay Deployer & Frontend Url Baker
# Supports:
#   --cloudflare
#   --oracle <ubuntu@ip> [--ssh-key <path>] [--domain <host>]
#   --set-url <https-url>
#   --dry-run

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${ROOT_DIR}"

MODE=""
ORACLE_TARGET=""
SSH_KEY=""
CUSTOM_DOMAIN=""
SET_URL=""
DRY_RUN=false

usage() {
  cat <<'EOF'
Usage: scripts/deploy-free-relay.sh [MODE] [OPTIONS]

Modes (pick one):
  --cloudflare                 Deploy Worker + Durable Object to Cloudflare Free Plan
  --oracle <user@ip>           Bootstrap Oracle Cloud Always Free Ubuntu host over SSH
  --set-url <https-url>        Configure an existing relay URL without deploying

Options:
  --ssh-key <path>             SSH private key for --oracle
  --domain <host>              Custom domain for --oracle (default: <ip-dashed>.sslip.io)
  --dry-run                    Print planned commands without deploying or modifying files
  -h, --help                   Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --cloudflare)
      [[ -z "${MODE}" ]] || { echo "Error: Specify only one mode (--cloudflare, --oracle, or --set-url)." >&2; exit 1; }
      MODE="cloudflare"
      shift
      ;;
    --oracle)
      [[ -z "${MODE}" ]] || { echo "Error: Specify only one mode (--cloudflare, --oracle, or --set-url)." >&2; exit 1; }
      [[ $# -ge 2 ]] || { echo "Error: --oracle requires <user@ip>." >&2; exit 1; }
      MODE="oracle"
      ORACLE_TARGET="$2"
      shift 2
      ;;
    --set-url)
      [[ -z "${MODE}" ]] || { echo "Error: Specify only one mode (--cloudflare, --oracle, or --set-url)." >&2; exit 1; }
      [[ $# -ge 2 ]] || { echo "Error: --set-url requires <https-url>." >&2; exit 1; }
      MODE="set-url"
      SET_URL="$2"
      shift 2
      ;;
    --ssh-key)
      [[ $# -ge 2 ]] || { echo "Error: --ssh-key requires a file path." >&2; exit 1; }
      SSH_KEY="$2"
      shift 2
      ;;
    --domain)
      [[ $# -ge 2 ]] || { echo "Error: --domain requires a hostname." >&2; exit 1; }
      CUSTOM_DOMAIN="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=true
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

if [[ -z "${MODE}" ]]; then
  echo "Error: Missing mode (--cloudflare, --oracle <user@ip>, or --set-url <https-url>)." >&2
  usage >&2
  exit 1
fi

run_cmd() {
  if [[ "${DRY_RUN}" == "true" ]]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

write_env_production() {
  local relay_url="$1"
  local env_file="${ROOT_DIR}/.env.production"
  if [[ "${DRY_RUN}" == "true" ]]; then
    echo "[dry-run] write VITE_DEFAULT_RELAY_URL=${relay_url} -> ${env_file}"
    return 0
  fi

  local tmp_file
  tmp_file="$(mktemp)"
  if [[ -f "${env_file}" ]]; then
    grep -v '^VITE_DEFAULT_RELAY_URL=' "${env_file}" > "${tmp_file}" || true
  fi
  printf 'VITE_DEFAULT_RELAY_URL=%s\n' "${relay_url}" >> "${tmp_file}"
  mv "${tmp_file}" "${env_file}"
  echo "==> Updated ${env_file}: VITE_DEFAULT_RELAY_URL=${relay_url}"
}

verify_relay_live() {
  local relay_url="$1"
  if [[ "${DRY_RUN}" == "true" ]]; then
    echo "[dry-run] curl -fsSL ${relay_url}/health"
    echo "[dry-run] curl -fsSL ${relay_url}/v1/blind/inspect"
    echo "[dry-run] live encrypted publish/SSE probe against ${relay_url}"
    return 0
  fi

  echo "==> Verifying ${relay_url}/health ..."
  curl -fsSL --max-time 10 "${relay_url}/health"
  echo ""

  echo "==> Verifying ${relay_url}/v1/blind/inspect ..."
  curl -fsSL --max-time 10 "${relay_url}/v1/blind/inspect"
  echo ""

  echo "==> Running live encrypted publish/SSE probe against ${relay_url} ..."
  node - "${relay_url}" <<'NODE'
const baseUrl = process.argv[2].replace(/\/+$/, '');
const crypto = globalThis.crypto;
const tagBytes = crypto.getRandomValues(new Uint8Array(16));
const tag = [...tagBytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const ac = new AbortController();
const timer = setTimeout(() => ac.abort(new Error('SSE probe timeout (15s)')), 15_000);

try {
  const sseRes = await fetch(`${baseUrl}/v1/blind/stream?tags=${tag}&client=deploy-probe-rx`, {
    signal: ac.signal,
    headers: { accept: 'text/event-stream' },
  });
  if (!sseRes.ok || !sseRes.body) {
    throw new Error(`SSE stream failed with HTTP ${sseRes.status}`);
  }

  const reader = sseRes.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let published = false;
  let verified = false;

  const probePayload = btoa('agora98-deploy-opaque-aead-probe');

  while (!verified) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });

    let idx;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      if (!published && frame.includes('event: ready')) {
        published = true;
        const pubRes = await fetch(`${baseUrl}/v1/blind/publish`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            routing_tag_hex: tag,
            sender_nonce: 'deploy-probe-tx',
            kind: 'mls_app_msg',
            epoch: 1,
            payload_b64: probePayload,
          }),
        });
        const pubJson = await pubRes.json();
        if (!pubRes.ok || !pubJson.ok) {
          throw new Error(`Publish probe failed: HTTP ${pubRes.status} ${JSON.stringify(pubJson)}`);
        }
      } else if (frame.includes('event: envelope') && frame.includes(probePayload)) {
        verified = true;
        break;
      }
    }
  }

  if (!verified) throw new Error('Did not observe published encrypted envelope over SSE');
  console.log('==> Live encrypted publish/SSE probe: PASS');
} finally {
  clearTimeout(timer);
  ac.abort();
}
NODE
}

DEPLOYED_URL=""

case "${MODE}" in
  cloudflare)
    if [[ "${DRY_RUN}" == "true" ]]; then
      run_cmd npx wrangler whoami
      run_cmd npx wrangler deploy --config deploy/cloudflare-worker/wrangler.toml
      DEPLOYED_URL="https://agora98-blind-relay.<your-subdomain>.workers.dev"
    else
      command -v npx >/dev/null 2>&1 || { echo "Error: 'npx' (Node.js) is required." >&2; exit 1; }
      if ! npx wrangler whoami >/dev/null 2>&1; then
        echo "Error: Wrangler is not authenticated with Cloudflare." >&2
        echo "Run the following command once to log in, then re-run:" >&2
        echo "  npx wrangler login" >&2
        exit 1
      fi

      DEPLOY_LOG="$(mktemp)"
      trap 'rm -f "${DEPLOY_LOG}"' EXIT
      npx wrangler deploy --config deploy/cloudflare-worker/wrangler.toml 2>&1 | tee "${DEPLOY_LOG}"

      DEPLOYED_URL="$(grep -Eo 'https://[A-Za-z0-9._-]+\.workers\.dev' "${DEPLOY_LOG}" | head -n 1 || true)"
      if [[ -z "${DEPLOYED_URL}" ]]; then
        echo "Error: Could not extract deployed https://*.workers.dev URL from wrangler output." >&2
        exit 1
      fi
    fi
    ;;

  oracle)
    ORACLE_HOST="${ORACLE_TARGET#*@}"
    if [[ -n "${CUSTOM_DOMAIN}" ]]; then
      EXPECTED_URL="https://${CUSTOM_DOMAIN}"
    else
      EXPECTED_URL="https://${ORACLE_HOST//./-}.sslip.io"
    fi

    SSH_OPTS=(-o StrictHostKeyChecking=accept-new)
    if [[ -n "${SSH_KEY}" ]]; then
      SSH_OPTS+=(-i "${SSH_KEY}")
    fi

    REMOTE_ARGS=()
    if [[ -n "${CUSTOM_DOMAIN}" ]]; then
      REMOTE_ARGS+=(--domain "${CUSTOM_DOMAIN}")
    fi

    if [[ "${DRY_RUN}" == "true" ]]; then
      run_cmd scp "${SSH_OPTS[@]}" deploy/oracle-cloud/bootstrap-oracle-free.sh "${ORACLE_TARGET}:/tmp/bootstrap-oracle-free.sh"
      run_cmd ssh "${SSH_OPTS[@]}" "${ORACLE_TARGET}" "sudo bash /tmp/bootstrap-oracle-free.sh ${REMOTE_ARGS[*]:-} && rm -f /tmp/bootstrap-oracle-free.sh"
      DEPLOYED_URL="${EXPECTED_URL}"
    else
      command -v ssh >/dev/null 2>&1 || { echo "Error: 'ssh' is required." >&2; exit 1; }
      command -v scp >/dev/null 2>&1 || { echo "Error: 'scp' is required." >&2; exit 1; }

      scp "${SSH_OPTS[@]}" deploy/oracle-cloud/bootstrap-oracle-free.sh "${ORACLE_TARGET}:/tmp/bootstrap-oracle-free.sh"
      ORACLE_LOG="$(mktemp)"
      trap 'rm -f "${ORACLE_LOG}"' EXIT
      ssh "${SSH_OPTS[@]}" "${ORACLE_TARGET}" "sudo bash /tmp/bootstrap-oracle-free.sh ${REMOTE_ARGS[*]:-} && rm -f /tmp/bootstrap-oracle-free.sh" | tee "${ORACLE_LOG}"

      DEPLOYED_URL="$(sed -n 's/^RELAY_URL=//p' "${ORACLE_LOG}" | tail -n 1 | tr -d '[:space:]' || true)"
      if [[ -z "${DEPLOYED_URL}" ]]; then
        DEPLOYED_URL="${EXPECTED_URL}"
      fi
    fi
    ;;

  set-url)
    DEPLOYED_URL="${SET_URL%/}"
    if [[ ! "${DEPLOYED_URL}" =~ ^https?:// ]]; then
      echo "Error: --set-url must start with https:// or http:// (got '${SET_URL}')." >&2
      exit 1
    fi
    ;;
esac

verify_relay_live "${DEPLOYED_URL}"
write_env_production "${DEPLOYED_URL}"
run_cmd npm run build

echo ""
echo "==> Relay configured: ${DEPLOYED_URL}"
