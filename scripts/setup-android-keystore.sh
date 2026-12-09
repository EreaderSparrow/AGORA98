#!/usr/bin/env bash
# ==============================================================================
# AGORA98 / NT98 — Deterministic Android Release Keystore Provisioner
# ==============================================================================
# Generates (or verifies) a persistent PKCS12 Android release signing keystore
# strictly OUTSIDE the git repository (`~/.nt98/nt98-release.keystore`) along
# with owner-only signing properties (`~/.nt98/nt98-release.properties`, 0600).
#
# WHY THIS EXISTS:
# Android requires every in-place OTA APK upgrade (`io.nt98.console`) to be
# signed by the exact same certificate. Using a single permanent release
# keystore prevents `INSTALL_FAILED_UPDATE_INCOMPATIBLE` and eliminates forced
# uninstalls that would otherwise wipe WebView/app storage.
# ==============================================================================

set -euo pipefail

KEYSTORE_DIR="${NT98_KEYSTORE_DIR:-${HOME}/.nt98}"
KEYSTORE_PATH="${ANDROID_KEYSTORE_PATH:-${KEYSTORE_DIR}/nt98-release.keystore}"
PROPS_PATH="${NT98_KEYSTORE_PROPS_PATH:-${KEYSTORE_DIR}/nt98-release.properties}"
KEY_ALIAS="${ANDROID_KEY_ALIAS:-nt98release}"

resolve_keytool() {
  if [ -n "${JAVA_HOME:-}" ] && [ -x "${JAVA_HOME}/bin/keytool" ]; then
    echo "${JAVA_HOME}/bin/keytool"
    return 0
  fi
  for candidate in \
    "/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home/bin/keytool" \
    "/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home/bin/keytool" \
    "/usr/local/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home/bin/keytool"
  do
    if [ -x "${candidate}" ]; then
      echo "${candidate}"
      return 0
    fi
  done
  if command -v keytool >/dev/null 2>&1; then
    command -v keytool
    return 0
  fi
  echo "ERROR: 'keytool' not found. Install OpenJDK 17+ or export JAVA_HOME." >&2
  exit 1
}

KEYTOOL_BIN="$(resolve_keytool)"

# Guard: refuse to write a private signing keystore inside the git working tree.
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
case "${KEYSTORE_PATH}" in
  "${REPO_ROOT}"/*)
    echo "ERROR: Refusing to place release keystore inside git repository (${KEYSTORE_PATH})." >&2
    echo "       Keep it outside git (default: ~/.nt98/nt98-release.keystore)." >&2
    exit 1
    ;;
esac

mkdir -p "${KEYSTORE_DIR}"
chmod 700 "${KEYSTORE_DIR}"

# Load existing properties if already provisioned.
if [ -f "${PROPS_PATH}" ]; then
  EXISTING_PASS="$(grep -E '^storePassword=' "${PROPS_PATH}" | head -n1 | cut -d'=' -f2- || true)"
  EXISTING_KEY_PASS="$(grep -E '^keyPassword=' "${PROPS_PATH}" | head -n1 | cut -d'=' -f2- || true)"
  EXISTING_ALIAS="$(grep -E '^keyAlias=' "${PROPS_PATH}" | head -n1 | cut -d'=' -f2- || true)"
  if [ -n "${EXISTING_ALIAS}" ]; then
    KEY_ALIAS="${ANDROID_KEY_ALIAS:-${EXISTING_ALIAS}}"
  fi
  KS_PASS="${ANDROID_KEYSTORE_PASSWORD:-${EXISTING_PASS}}"
  KEY_PASS="${ANDROID_KEY_PASSWORD:-${EXISTING_KEY_PASS:-${KS_PASS}}}"
else
  KS_PASS="${ANDROID_KEYSTORE_PASSWORD:-}"
  KEY_PASS="${ANDROID_KEY_PASSWORD:-}"
fi

if [ -z "${KS_PASS}" ]; then
  if command -v openssl >/dev/null 2>&1; then
    KS_PASS="$(openssl rand -hex 24)"
  else
    KS_PASS="$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 36)"
  fi
fi
if [ -z "${KEY_PASS}" ]; then
  KEY_PASS="${KS_PASS}"
fi

if [ ! -f "${KEYSTORE_PATH}" ]; then
  echo "[NT98] Generating permanent Android release keystore at ${KEYSTORE_PATH} ..."
  "${KEYTOOL_BIN}" -genkeypair \
    -keystore "${KEYSTORE_PATH}" \
    -storetype PKCS12 \
    -storepass "${KS_PASS}" \
    -keypass "${KEY_PASS}" \
    -alias "${KEY_ALIAS}" \
    -keyalg RSA \
    -keysize 4096 \
    -sigalg SHA256withRSA \
    -validity 10000 \
    -dname "CN=AGORA98 Release Signing, OU=Zero-Trust Mobile, O=AGORA98, C=US"
  chmod 600 "${KEYSTORE_PATH}"
else
  echo "[NT98] Verified existing Android release keystore at ${KEYSTORE_PATH}"
  chmod 600 "${KEYSTORE_PATH}"
fi

cat > "${PROPS_PATH}" <<EOF
storeFile=${KEYSTORE_PATH}
storePassword=${KS_PASS}
keyAlias=${KEY_ALIAS}
keyPassword=${KEY_PASS}
EOF
chmod 600 "${PROPS_PATH}"

CERT_INFO="$("${KEYTOOL_BIN}" -list -v -keystore "${KEYSTORE_PATH}" -storepass "${KS_PASS}" -alias "${KEY_ALIAS}")"
SHA256_FP="$(printf '%s\n' "${CERT_INFO}" | grep -E 'SHA256:|SHA-256:' | head -n1 | sed -E 's/^[[:space:]]+//')"

echo ""
echo "=============================================================================="
echo " AGORA98 (io.nt98.console) Permanent Android Release Signing Ready"
echo "=============================================================================="
echo " Keystore Path : ${KEYSTORE_PATH} (outside git, mode 0600)"
echo " Gradle Props  : ${PROPS_PATH} (mode 0600)"
echo " Key Alias     : ${KEY_ALIAS}"
echo " ${SHA256_FP}"
echo "------------------------------------------------------------------------------"
echo " Configure GitHub Actions Release Secrets (run once per repository):"
echo ""
echo "   base64 < \"${KEYSTORE_PATH}\" | tr -d '\\n' | gh secret set ANDROID_KEYSTORE_BASE64"
echo "   grep '^storePassword=' \"${PROPS_PATH}\" | cut -d'=' -f2- | tr -d '\\n' | gh secret set ANDROID_KEYSTORE_PASSWORD"
echo "   printf '%s' \"${KEY_ALIAS}\" | gh secret set ANDROID_KEY_ALIAS"
echo "   grep '^keyPassword=' \"${PROPS_PATH}\" | cut -d'=' -f2- | tr -d '\\n' | gh secret set ANDROID_KEY_PASSWORD"
echo "=============================================================================="
