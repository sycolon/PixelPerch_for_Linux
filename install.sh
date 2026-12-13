#!/usr/bin/env bash
# Installs PixelPerch for the current user: the daemon, its D-Bus activation
# file and the GNOME Shell extension. No root needed.
#   ./install.sh              build and install
#   ./install.sh --uninstall  remove (your notes and reminders are kept)
set -euo pipefail

UUID="pixelperch@pixelperch.local"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bin="$HOME/.local/bin"
ext="$HOME/.local/share/gnome-shell/extensions/$UUID"
svc="$HOME/.local/share/dbus-1/services/org.pixelperch.Core.service"

if [[ "${1:-}" == "--uninstall" ]]; then
    gnome-extensions disable "$UUID" 2>/dev/null || true
    pkill -x pixelperch-daemon 2>/dev/null || true
    rm -rf "$ext" "$svc" "$bin/pixelperch-daemon"
    echo "Removed. Notes and reminders stay in ~/.local/share/pixelperch."
    exit 0
fi

command -v cargo >/dev/null || { echo "Rust 1.85 or newer is needed: sudo apt install cargo, or https://rustup.rs" >&2; exit 1; }

cargo build --release --manifest-path "$here/Cargo.toml" -p pixelperch-daemon
pkill -x pixelperch-daemon 2>/dev/null || true
install -Dm755 "$here/target/release/pixelperch-daemon" "$bin/pixelperch-daemon"

# D-Bus starts the daemon the first time the extension (or anything) calls it.
mkdir -p "$(dirname "$svc")"
cat > "$svc" <<SERVICE
[D-BUS Service]
Name=org.pixelperch.Core
Exec=$bin/pixelperch-daemon
SERVICE

rm -rf "$ext"
mkdir -p "$ext"
cp -r "$here/extension/$UUID/." "$ext/"
# GNOME reads the compiled schema (the search shortcut lives in it).
if command -v glib-compile-schemas >/dev/null; then
    glib-compile-schemas "$ext/schemas"
fi

if gnome-extensions enable "$UUID" 2>/dev/null; then
    echo "Installed and enabled."
else
    echo "Installed. GNOME on Wayland only finds new extensions at login:"
    echo "log out, log in, then run: gnome-extensions enable $UUID"
fi
