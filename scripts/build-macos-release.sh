#!/usr/bin/env bash
set -euo pipefail

# tauri-action invokes this script in place of the Tauri CLI.
pnpm tauri "$@"

# Check the app in the actual installer before tauri-action uploads it.
shopt -s nullglob
target_dir=${CARGO_TARGET_DIR:-src-tauri/target}
dmgs=("$target_dir"/aarch64-apple-darwin/release/bundle/dmg/*.dmg)
if [[ ${#dmgs[@]} -ne 1 ]]; then
  echo "Expected one Apple silicon DMG, found ${#dmgs[@]}" >&2
  exit 1
fi

hdiutil verify "${dmgs[0]}"
mount_root=$(mktemp -d)
mount_dir="$mount_root/dmg"
mkdir "$mount_dir"
trap 'rmdir "$mount_dir" "$mount_root"' EXIT
hdiutil attach -readonly -nobrowse -mountpoint "$mount_dir" "${dmgs[0]}"
trap 'hdiutil detach "$mount_dir"; rmdir "$mount_dir" 2>/dev/null || true; rmdir "$mount_root"' EXIT

app="$mount_dir/DB Explorer.app"
codesign --verify --deep --strict --verbose=2 "$app"

# Developer ID releases must include a notarization ticket; ad-hoc builds
# have a valid code signature but cannot be notarized.
if [[ ${APPLE_SIGNING_IDENTITY:-} != '-' ]]; then
  xcrun stapler validate "$app"
fi
