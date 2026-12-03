#!/usr/bin/env bash
# Debian/RPM post-remove hook for Nova.
# On `upgrade`, user data/settings stay untouched.
# On `remove` (package uninstalled), autostart & caches are removed and onboarding is reset so reinstalling shows Setup.
# On `purge`, all local Nova Data and legacy traces are also removed.
set -eu

ACTION="${1:-}"
[ "$ACTION" = "remove" ] || [ "$ACTION" = "purge" ] || exit 0

TARGET_USER="${SUDO_USER:-}"
if [ -n "$TARGET_USER" ] && [ "$TARGET_USER" != "root" ]; then
  UHOME="$(getent passwd "$TARGET_USER" 2>/dev/null | cut -d: -f6 || true)"
else
  UHOME="${HOME:-}"
fi

if [ -n "$UHOME" ] && [ -d "$UHOME" ] && [ "$UHOME" != "/" ]; then
  rm -f "$UHOME/.config/autostart/nova.desktop" "$UHOME/.config/autostart/roamies.desktop" 2>/dev/null || true
  rm -rf "$UHOME/.cache/pocket-tts" "$UHOME/.cache/nova" "$UHOME/.cache/com.ciphersatoru.nova" 2>/dev/null || true

  if [ "$ACTION" = "purge" ]; then
    rm -rf "$UHOME/Nova/Data" "$UHOME/.gg/sidekick" "$UHOME/.gg/sidekick.json" "$UHOME/.gg/sidekick.json.bak" 2>/dev/null || true
    rmdir "$UHOME/Nova" 2>/dev/null || true
  elif [ -f "$UHOME/Nova/Data/settings.json" ] && command -v python3 >/dev/null 2>&1; then
    python3 - "$UHOME/Nova/Data/settings.json" <<'PY' 2>/dev/null || true
import json, os, sys
p = sys.argv[1]
try:
    with open(p, "r", encoding="utf-8") as f:
        d = json.load(f)
    if isinstance(d, dict):
        d["onboarded"] = False
        d["onboardStep"] = 0
        d["introDone"] = False
        tmp = p + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(d, f, indent=2)
        os.replace(tmp, p)
except Exception:
    pass
PY
  fi
fi

rmdir /usr/lib/Nova 2>/dev/null || true
exit 0
