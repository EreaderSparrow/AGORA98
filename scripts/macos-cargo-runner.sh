#!/usr/bin/env sh
set -e
BIN="$1"
shift
case "$BIN" in
  */nt98-console)
    SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
    ENT="$SCRIPT_DIR/../src-tauri/Entitlements.plist"
    if [ -f "$ENT" ] && [ -x /usr/bin/codesign ]; then
      /usr/bin/codesign --force --sign - --entitlements "$ENT" --identifier io.nt98.console "$BIN" >/dev/null 2>&1 || true
    fi
    ;;
esac
exec "$BIN" "$@"
