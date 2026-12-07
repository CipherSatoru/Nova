#!/usr/bin/env bash
# Nova one-line installer for macOS and Linux.
#
#   curl -fsSL https://raw.githubusercontent.com/CipherSatoru/Nova/main/get.sh | bash
#
# macOS: downloads the latest release's DMG for this Mac's chip, puts Nova.app in /Applications (or
# ~/Applications when /Applications isn't writable) and opens it. Files curl downloads carry no Gatekeeper
# quarantine flag, so the unsigned build opens without the "damaged" warning.
# Linux (beta, x86_64): installs the .deb/.rpm package for your distro (or AppImage fallback) and starts it.
#
# Options:
#   --version <tag>   install that release (for example v0.2.0) instead of the latest
#   --no-open         install only, don't start Nova
#   --uninstall       remove Nova, autostart entry, caches, and Nova Data cleanly
#   -h, --help        show this help
#
# Environment:
#   NOVA_VERSION    same as --version
#   NOVA_REPO       GitHub owner/repo to download from (default CipherSatoru/Nova)
#   NOVA_URL        exact file URL to install instead (file:// works; used for testing)
#   NOVA_APP_DIR    folder to install into (default /Applications on macOS, ~/Applications on Linux)
#
# Written for bash 3.2 (stock macOS). The whole script lives in main(), called on the last line, so a
# download cut off halfway through runs nothing.

set -euo pipefail

say()  { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die()  { printf 'error: %s\n' "$1" >&2; exit "${2:-1}"; }
have() { command -v "$1" >/dev/null 2>&1; }

usage() { sed -n '2,21p' "${BASH_SOURCE[0]:-$0}" 2>/dev/null | sed 's/^# \{0,1\}//' || true; }

# Release asset names. Keep in step with the "Attach to a draft release" step in .github/workflows/release.yml.
asset_for() {
  case "$1" in
    Darwin-arm64) echo "Nova-macos-arm64.dmg" ;;
    Darwin-x86_64) echo "Nova-macos-x64.dmg" ;;
    Linux-x86_64)
      if have apt-get || have dpkg; then echo "Nova-linux-x64.deb"
      elif have dnf || have yum || have zypper || have rpm; then echo "Nova-linux-x64.rpm"
      else echo "Nova-linux-x64.tar.gz"
      fi ;;
    *) return 1 ;;
  esac
}

install_macos() {
  local file="$1" tmp="$2" open="$3" mnt app dest
  mnt="$tmp/mnt"
  mkdir -p "$mnt"
  hdiutil attach -nobrowse -readonly -noautoopen -mountpoint "$mnt" "$file" >/dev/null 2>&1 \
    || die "couldn't open the downloaded disk image."
  app=""
  for app in "$mnt"/*.app; do break; done
  if [ -z "$app" ] || [ ! -d "$app" ]; then
    hdiutil detach -quiet "$mnt" || true
    die "the disk image has no app inside."
  fi

  dest="${NOVA_APP_DIR:-/Applications}"
  if [ -z "${NOVA_APP_DIR:-}" ] && [ ! -w "$dest" ]; then
    dest="$HOME/Applications"
    mkdir -p "$dest"
    warn "/Applications isn't writable for this user, so Nova goes in $dest."
  fi

  # Quit a running copy first so the new one replaces it cleanly.
  osascript -e 'tell application id "com.ciphersatoru.nova" to quit' >/dev/null 2>&1 || true
  # The menu bar app keeps running after that quit, so the old version would stay in memory: end it and its helpers
  # (the Node sidecar leads its own process group and outlives it otherwise), waiting up to 5 s.
  pkill -f '/Nova\.app/Contents/MacOS/' >/dev/null 2>&1 || true
  for _ in 1 2 3 4 5; do pgrep -f '/Nova\.app/Contents/MacOS/' >/dev/null 2>&1 || break; sleep 1; done

  say "-> installing to $dest/Nova.app"
  rm -rf "$dest/Nova.app"
  ditto "$app" "$dest/Nova.app" || { hdiutil detach -quiet "$mnt" || true; die "couldn't copy Nova.app to $dest."; }
  hdiutil detach -quiet "$mnt" || true
  # Belt and braces: curl sets no quarantine flag, but clear one if something else did.
  xattr -dr com.apple.quarantine "$dest/Nova.app" 2>/dev/null || true

  if [ "$open" -eq 1 ]; then open "$dest/Nova.app"; fi
  say "Nova is installed in $dest/Nova.app"
}

run_priv() {
  if [ "$(id -u)" -eq 0 ]; then "$@";
  elif [ -r /dev/tty ]; then sudo "$@" < /dev/tty;
  else sudo "$@"; fi
}

launch_linux_bin() {
  if [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
    local app_bin
    app_bin="$(command -v nova || command -v Nova || true)"
    if [ -n "$app_bin" ]; then
      nohup "$app_bin" >/dev/null 2>&1 &
    fi
  else
    say "No desktop session found, so Nova wasn't started. Start it from your app menu."
  fi
}

install_linux() {
  local file="$1" open="$2" dir bin apps

  case "$file" in
    *.deb)
      pkill -x nova >/dev/null 2>&1 || true
      say "-> installing package $file"
      if have apt-get; then
        run_priv apt-get install -y "$file" || die "couldn't install $file with apt-get."
      else
        run_priv dpkg -i "$file" || die "couldn't install $file with dpkg."
      fi
      if [ "$open" -eq 1 ]; then launch_linux_bin; fi
      say "Nova is installed"
      return 0
      ;;
    *.rpm)
      pkill -x nova >/dev/null 2>&1 || true
      say "-> installing package $file"
      if have dnf; then
        run_priv dnf install -y "$file" || die "couldn't install $file with dnf."
      elif have yum; then
        run_priv yum localinstall -y "$file" || die "couldn't install $file with yum."
      elif have zypper; then
        run_priv zypper --non-interactive install -y --allow-unsigned-rpm "$file" || die "couldn't install $file with zypper."
      else
        run_priv rpm -Uvh "$file" || die "couldn't install $file with rpm."
      fi
      if [ "$open" -eq 1 ]; then launch_linux_bin; fi
      say "Nova is installed"
      return 0
      ;;
    *.tar.gz)
      dir="${NOVA_APP_DIR:-$HOME/.local/lib/Nova}"
      bindir="${XDG_BIN_HOME:-$HOME/.local/bin}"
      apps="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
      icondir="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/128x128/apps"
      pkill -x nova >/dev/null 2>&1 || true
      say "-> installing to $dir"
      ext="$work/extract"
      mkdir -p "$ext" "$bindir" "$apps" "$icondir" "$(dirname "$dir")"
      tar -xzf "$file" -C "$ext" || die "couldn't unpack $file."
      src="$ext/Nova"
      [ -d "$src" ] || src="$ext"
      [ -f "$src/nova" ] || die "unexpected archive layout in $file."
      chmod +x "$src/nova" "$src/nova-node" "$src/nova-voice" 2>/dev/null || true
      rm -rf "$dir.old"
      [ -e "$dir" ] && mv "$dir" "$dir.old"
      mv "$src" "$dir"
      rm -rf "$dir.old"
      ln -sf "$dir/nova" "$bindir/nova"
      [ -f "$dir/icons/128x128.png" ] && cp "$dir/icons/128x128.png" "$icondir/nova.png" || true

      cat > "$apps/nova.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Nova
Comment=AI desktop companion
Exec="$dir/nova" %U
Icon=nova
StartupWMClass=nova
Terminal=false
Categories=Utility;
EOF

      if ! ldconfig -p 2>/dev/null | grep -q 'libwebkit2gtk-4\.1\.so'; then
        if have pacman; then
          warn "Missing system runtime libraries. Install them with: sudo pacman -S --needed webkit2gtk-4.1 gst-plugins-good gst-plugin-pipewire pipewire-pulse pipewire-alsa xdg-utils python-gobject libsecret"
        else
          warn "Nova needs WebKitGTK 4.1 (libwebkit2gtk-4.1), GStreamer PipeWire/good plugins, xdg-utils, python-gobject, and libsecret."
        fi
      fi
      case ":$PATH:" in *":$bindir:"*) ;; *) say "Tip: add $bindir to PATH to launch 'nova' from a terminal." ;; esac

      if [ "$open" -eq 1 ]; then
        if [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
          nohup "$dir/nova" >/dev/null 2>&1 &
        else
          say "No desktop session found, so Nova wasn't started. Start it from your app menu."
        fi
      fi
      say "Nova is installed in $dir"
      return 0
      ;;
  esac

  dir="${NOVA_APP_DIR:-$HOME/Applications}"
  mkdir -p "$dir"
  bin="$dir/Nova.AppImage"
  apps="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
  mkdir -p "$apps"

  pkill -f "$bin" >/dev/null 2>&1 || true
  say "-> installing to $bin"
  cp "$file" "$bin.new"
  chmod +x "$bin.new"
  mv -f "$bin.new" "$bin"

  cat > "$apps/nova.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Nova
Comment=AI desktop companion
Exec="$bin" %U
Icon=nova
StartupWMClass=nova
Terminal=false
Categories=Utility;
EOF

  if ! ldconfig -p 2>/dev/null | grep -q 'libfuse\.so\.2'; then
    warn "AppImages need FUSE 2 (libfuse2 / fuse-libs). If Nova doesn't start, install it with your package manager."
  fi

  if [ "$open" -eq 1 ]; then
    if [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
      nohup "$bin" >/dev/null 2>&1 &
    else
      say "No desktop session found, so Nova wasn't started. Start it from your app menu."
    fi
  fi
  say "Nova is installed in $bin"
}

uninstall_nova() {
  local os
  os="$(uname -s)"
  pkill -x nova >/dev/null 2>&1 || true
  pkill -f 'Nova\.AppImage' >/dev/null 2>&1 || true
  if [ "$os" = Darwin ]; then
    osascript -e 'tell application id "com.ciphersatoru.nova" to quit' >/dev/null 2>&1 || true
    rm -rf "/Applications/Nova.app" "$HOME/Applications/Nova.app" "$HOME/Library/Application Support/com.ciphersatoru.nova" "$HOME/Library/Caches/pocket-tts"
  else
    if have dpkg && dpkg -s nova >/dev/null 2>&1; then
      run_priv apt-get purge -y nova 2>/dev/null || run_priv dpkg --purge nova || true
    elif have rpm && rpm -q nova >/dev/null 2>&1; then
      run_priv rpm -e nova || true
    fi
    rm -rf "${NOVA_APP_DIR:-$HOME/.local/lib/Nova}"
    rm -f "${NOVA_APP_DIR:-$HOME/Applications}/Nova.AppImage" \
      "${XDG_BIN_HOME:-$HOME/.local/bin}/nova" \
      "${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/128x128/apps/nova.png" \
      "${XDG_DATA_HOME:-$HOME/.local/share}/applications/nova.desktop" \
      "${XDG_CONFIG_HOME:-$HOME/.config}/autostart/nova.desktop" \
      "${XDG_CONFIG_HOME:-$HOME/.config}/autostart/roamies.desktop"
    rm -rf "${XDG_CACHE_HOME:-$HOME/.cache}/pocket-tts" "${XDG_CACHE_HOME:-$HOME/.cache}/nova"
  fi
  rm -rf "$HOME/Nova/Data" "$HOME/.gg/sidekick" "$HOME/.gg/sidekick.json" "$HOME/.gg/sidekick.json.bak"
  rmdir "$HOME/Nova" 2>/dev/null || true
  say "Nova and its local data have been removed."
}

main() {
  local version="${NOVA_VERSION:-}" open=1 uninstall=0
  local repo="${NOVA_REPO:-CipherSatoru/Nova}"

  while [ $# -gt 0 ]; do
    case "$1" in
      --version) [ $# -ge 2 ] || die "--version needs a release tag, for example v0.2.0" 64; version="$2"; shift 2 ;;
      --version=*) version="${1#--version=}"; shift ;;
      --no-open) open=0; shift ;;
      --uninstall) uninstall=1; shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "unknown option: $1 (try --help)" 64 ;;
    esac
  done

  if [ "$(id -u)" -eq 0 ]; then
    die "please don't run this as root (or with sudo). Run it as your normal user."
  fi
  if [ "$uninstall" -eq 1 ]; then uninstall_nova; exit 0; fi
  have curl || die "curl is missing. Install it and run this again." 69

  local os arch
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$arch" in aarch64) arch="arm64" ;; amd64) arch="x86_64" ;; esac
  # A shell running under Rosetta reports x86_64 on Apple silicon; install the native build anyway.
  if [ "$os" = Darwin ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then arch="arm64"; fi

  local name
  name="$(asset_for "$os-$arch")" || die "there's no Nova build for $os $arch yet. Builds exist for macOS (Apple silicon and Intel) and Linux x86_64; Windows uses get.ps1." 1
  if [ "$os" = Darwin ] && ! { have hdiutil && have ditto; }; then die "hdiutil and ditto are missing; is this really macOS?" 69; fi

  local url="${NOVA_URL:-}"
  if [ -n "$url" ]; then
    name="$(basename "${url%%\?*}")"
  else
    if [ -n "$version" ]; then url="https://github.com/$repo/releases/download/$version/$name"
    else url="https://github.com/$repo/releases/latest/download/$name"
    fi
  fi

  local tmp
  tmp="$(mktemp -d 2>/dev/null || mktemp -d -t nova)"
  # shellcheck disable=SC2064
  trap "hdiutil detach -quiet '$tmp/mnt' >/dev/null 2>&1 || true; rm -rf '$tmp'" EXIT INT TERM

  say "Nova installer"
  say "-> downloading $url"
  curl -fL --progress-bar "$url" -o "$tmp/$name" \
    || die "download failed: $url. Check your internet connection, or that the release exists." 1

  if [ "$os" = Darwin ]; then install_macos "$tmp/$name" "$tmp" "$open"
  else install_linux "$tmp/$name" "$open"
  fi
}

main "$@"
