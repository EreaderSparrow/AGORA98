#!/usr/bin/env bash
set -euo pipefail

# AGORA98 / NT98 — Idempotent 1-Command Oracle Cloud Always Free Installer
# Supports Ubuntu 22.04 / 24.04 on both Ampere ARM64 (aarch64) and AMD64 (x86_64).
# Installs:
#   1. Verified nt98-relayd + nt98-sfud release binaries (with SHA256SUMS.txt check)
#   2. Oracle Ubuntu iptables INPUT firewall openings (80/tcp, 443/tcp, 443/udp, 4199/udp)
#   3. Hardened systemd units (DynamicUser=yes, MemoryMax=32M, NoNewPrivileges=yes, ProtectSystem=strict)
#   4. Official Caddy reverse proxy with auto-TLS (<PUBLIC_IP_DASHED>.sslip.io or --domain)

RELEASE_REPO="EreaderSparrow/AGORA98"
RELEASE_TAG="latest"
CUSTOM_DOMAIN=""
DRY_RUN=false

usage() {
  cat <<'EOF'
Usage: sudo bash bootstrap-oracle-free.sh [OPTIONS]

Options:
  --domain <host>   Custom TLS domain (default: <PUBLIC_IP_DASHED>.sslip.io)
  --tag <tag>       GitHub release tag (default: latest)
  --dry-run         Print actions without modifying the host
  -h, --help        Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain)
      [[ $# -ge 2 ]] || { echo "Error: --domain requires a hostname" >&2; exit 1; }
      CUSTOM_DOMAIN="$2"
      shift 2
      ;;
    --tag)
      [[ $# -ge 2 ]] || { echo "Error: --tag requires a tag" >&2; exit 1; }
      RELEASE_TAG="$2"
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

run_cmd() {
  if [[ "${DRY_RUN}" == "true" ]]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

if [[ "${DRY_RUN}" == "false" && "$(id -u)" -ne 0 ]]; then
  if command -v sudo >/dev/null 2>&1; then
    exec sudo -E bash "$0" "$@"
  fi
  echo "Error: Please run as root (or via sudo)." >&2
  exit 1
fi

HOST_ARCH="$(uname -m)"
case "${HOST_ARCH}" in
  aarch64|arm64)
    ASSET_ARCH="linux-arm64"
    ;;
  x86_64|amd64)
    ASSET_ARCH="linux-x64"
    ;;
  *)
    echo "Error: Unsupported CPU architecture '${HOST_ARCH}' (expected aarch64 or x86_64)." >&2
    exit 1
    ;;
esac

if [[ "${RELEASE_TAG}" == "latest" ]]; then
  BASE_URL="https://github.com/${RELEASE_REPO}/releases/latest/download"
else
  BASE_URL="https://github.com/${RELEASE_REPO}/releases/download/${RELEASE_TAG}"
fi

detect_public_ip() {
  local ip=""
  for url in \
    "https://api.ipify.org" \
    "https://ifconfig.me/ip" \
    "https://checkip.amazonaws.com"
  do
    ip="$(curl -4 -fsSL --max-time 5 "${url}" 2>/dev/null | tr -d '[:space:]' || true)"
    if [[ "${ip}" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      printf '%s\n' "${ip}"
      return 0
    fi
  done
  return 1
}

if [[ -n "${CUSTOM_DOMAIN}" ]]; then
  RELAY_DOMAIN="${CUSTOM_DOMAIN}"
else
  if [[ "${DRY_RUN}" == "true" ]]; then
    PUBLIC_IP="203.0.113.10"
  else
    PUBLIC_IP="$(detect_public_ip)" || {
      echo "Error: Could not auto-detect public IPv4 address. Pass --domain <host>." >&2
      exit 1
    }
  fi
  RELAY_DOMAIN="${PUBLIC_IP//./-}.sslip.io"
fi

echo "==> AGORA98 Oracle Always Free Bootstrap"
echo "    Arch:         ${HOST_ARCH} -> ${ASSET_ARCH}"
echo "    Release Base: ${BASE_URL}"
echo "    Relay Domain: ${RELAY_DOMAIN}"

# 1. Base packages
if [[ "${DRY_RUN}" == "true" ]]; then
  echo "[dry-run] apt-get update && apt-get install -y curl ca-certificates iptables-persistent netfilter-persistent gnupg debian-keyring debian-archive-keyring apt-transport-https"
else
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -y
  apt-get install -y \
    curl \
    ca-certificates \
    iptables-persistent \
    netfilter-persistent \
    gnupg \
    debian-keyring \
    debian-archive-keyring \
    apt-transport-https
fi

# 2. Download & SHA-256 verify nt98-relayd + nt98-sfud
RELAYD_ASSET="nt98-relayd-${ASSET_ARCH}"
SFUD_ASSET="nt98-sfud-${ASSET_ARCH}"

if [[ "${DRY_RUN}" == "true" ]]; then
  echo "[dry-run] curl -fsSL ${BASE_URL}/${RELAYD_ASSET} -o /tmp/nt98/${RELAYD_ASSET}"
  echo "[dry-run] curl -fsSL ${BASE_URL}/${SFUD_ASSET} -o /tmp/nt98/${SFUD_ASSET}"
  echo "[dry-run] curl -fsSL ${BASE_URL}/SHA256SUMS.txt -o /tmp/nt98/SHA256SUMS.txt"
  echo "[dry-run] sha256sum -c verified sums -> install to /usr/local/bin/{nt98-relayd,nt98-sfud}"
else
  STAGE_DIR="$(mktemp -d)"
  trap 'rm -rf "${STAGE_DIR}"' EXIT

  curl -fsSL "${BASE_URL}/${RELAYD_ASSET}" -o "${STAGE_DIR}/${RELAYD_ASSET}"
  curl -fsSL "${BASE_URL}/${SFUD_ASSET}" -o "${STAGE_DIR}/${SFUD_ASSET}"
  curl -fsSL "${BASE_URL}/SHA256SUMS.txt" -o "${STAGE_DIR}/SHA256SUMS.txt"

  (
    cd "${STAGE_DIR}"
    grep -E "(^|[ *])${RELAYD_ASSET}$|(^|[ *])${SFUD_ASSET}$" SHA256SUMS.txt > SHA256SUMS.filtered
    if [[ ! -s SHA256SUMS.filtered ]]; then
      echo "Error: SHA256SUMS.txt does not contain entries for ${RELAYD_ASSET} and ${SFUD_ASSET}" >&2
      exit 1
    fi
    sha256sum -c SHA256SUMS.filtered
  )

  install -m 0755 "${STAGE_DIR}/${RELAYD_ASSET}" /usr/local/bin/nt98-relayd
  install -m 0755 "${STAGE_DIR}/${SFUD_ASSET}" /usr/local/bin/nt98-sfud
fi

# 3. Fix Oracle Ubuntu default iptables INPUT REJECT rule (insert ACCEPT before REJECT)
ensure_iptables_accept() {
  local proto="$1"
  local port="$2"
  if iptables -C INPUT -p "${proto}" --dport "${port}" -j ACCEPT 2>/dev/null; then
    return 0
  fi
  local reject_line
  reject_line="$(iptables -L INPUT --line-numbers -n | awk '/REJECT/{print $1; exit}')"
  if [[ -n "${reject_line}" ]]; then
    iptables -I INPUT "${reject_line}" -p "${proto}" --dport "${port}" -j ACCEPT
  else
    iptables -A INPUT -p "${proto}" --dport "${port}" -j ACCEPT
  fi
}

if [[ "${DRY_RUN}" == "true" ]]; then
  echo "[dry-run] iptables: ensure ACCEPT before REJECT for 80/tcp, 443/tcp, 443/udp, 4199/udp + netfilter-persistent save"
else
  ensure_iptables_accept tcp 80
  ensure_iptables_accept tcp 443
  ensure_iptables_accept udp 443
  ensure_iptables_accept udp 4199
  if command -v netfilter-persistent >/dev/null 2>&1; then
    netfilter-persistent save
  elif [[ -d /etc/iptables ]]; then
    iptables-save > /etc/iptables/rules.v4
  fi
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
    ufw allow 80/tcp
    ufw allow 443/tcp
    ufw allow 443/udp
    ufw allow 4199/udp
  fi
fi

# 4. Install official Caddy
if [[ "${DRY_RUN}" == "true" ]]; then
  echo "[dry-run] install official caddy package and write /etc/caddy/Caddyfile for ${RELAY_DOMAIN}"
else
  if ! command -v caddy >/dev/null 2>&1; then
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
    apt-get update -y
    apt-get install -y caddy
  fi

  mkdir -p /etc/caddy
  cat <<EOF > /etc/caddy/Caddyfile
${RELAY_DOMAIN} {
    handle /v1/blind/stream* {
        reverse_proxy 127.0.0.1:4198 {
            flush_interval -1
            transport http {
                read_timeout 0
                write_timeout 0
            }
        }
    }

    handle {
        reverse_proxy 127.0.0.1:4198
    }
}
EOF
fi

# 5. Install hardened systemd units
if [[ "${DRY_RUN}" == "true" ]]; then
  echo "[dry-run] write /etc/systemd/system/nt98-relayd.service and /etc/systemd/system/nt98-sfud.service"
  echo "[dry-run] systemctl daemon-reload && systemctl enable --now nt98-relayd nt98-sfud caddy"
  echo "[dry-run] /usr/local/bin/nt98-relayd --self-test && /usr/local/bin/nt98-sfud --self-test"
  echo "[dry-run] curl -fsSL https://${RELAY_DOMAIN}/health"
  echo "RELAY_URL=https://${RELAY_DOMAIN}"
  exit 0
fi

cat <<'EOF' > /etc/systemd/system/nt98-relayd.service
[Unit]
Description=NT98 Blind Relay (opaque rotating-tag router, 0 usernames, 0 disk writes)
Documentation=https://github.com/EreaderSparrow/AGORA98
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/local/bin/nt98-relayd --bind 127.0.0.1:4198 --p2p-budget-mib 6
Restart=on-failure
RestartSec=2s

MemoryHigh=16M
MemoryMax=32M
MemorySwapMax=0
TasksMax=64
LimitNOFILE=8192
LimitCORE=0

DynamicUser=yes
UMask=0077
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
NoNewPrivileges=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
ProtectProc=invisible
ProcSubset=pid
PrivateUsers=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
MemoryDenyWriteExecute=yes
RemoveIPC=yes
RestrictAddressFamilies=AF_INET AF_INET6
CapabilityBoundingSet=
AmbientCapabilities=
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallFilter=~@privileged @resources @mount @debug @cpu-emulation @obsolete @raw-io @reboot @swap

[Install]
WantedBy=multi-user.target
EOF

cat <<'EOF' > /etc/systemd/system/nt98-sfud.service
[Unit]
Description=NT98 Blind Media SFU (forwards SFrame/RTP bytes unchanged; holds no media keys)
Documentation=https://github.com/EreaderSparrow/AGORA98
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
Environment=NT98_E2EE_REQUIRED=1
ExecStart=/usr/local/bin/nt98-sfud --listen 0.0.0.0:4199
Restart=on-failure
RestartSec=2s

MemoryHigh=16M
MemoryMax=32M
MemorySwapMax=0
TasksMax=64
LimitNOFILE=8192
LimitCORE=0

DynamicUser=yes
UMask=0077
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
NoNewPrivileges=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
ProtectProc=invisible
ProcSubset=pid
PrivateUsers=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
MemoryDenyWriteExecute=yes
RemoveIPC=yes
RestrictAddressFamilies=AF_INET AF_INET6
CapabilityBoundingSet=
AmbientCapabilities=
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallFilter=~@privileged @resources @mount @debug @cpu-emulation @obsolete @raw-io @reboot @swap

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable nt98-relayd nt98-sfud caddy
systemctl restart nt98-relayd nt98-sfud caddy

# 6. Built-in daemon self-tests & live HTTPS health verification
/usr/local/bin/nt98-relayd --self-test
/usr/local/bin/nt98-sfud --self-test

curl -fsSL http://127.0.0.1:4198/health >/dev/null

echo "==> Waiting for Caddy TLS certificate for https://${RELAY_DOMAIN}/health ..."
HEALTH_OK=false
for _ in $(seq 1 15); do
  if curl -fsSL --max-time 5 "https://${RELAY_DOMAIN}/health"; then
    echo ""
    HEALTH_OK=true
    break
  fi
  sleep 2
done

if [[ "${HEALTH_OK}" != "true" ]]; then
  echo "Error: https://${RELAY_DOMAIN}/health did not respond within 30s. Check 'journalctl -u caddy -n 50' and Oracle Cloud Security List (80/tcp, 443/tcp, 443/udp, 4199/udp)." >&2
  exit 1
fi

echo "RELAY_URL=https://${RELAY_DOMAIN}"
