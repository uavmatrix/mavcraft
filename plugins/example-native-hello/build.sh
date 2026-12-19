#!/bin/sh
# Builds the helper program for this computer into bin/<platform>/, where
# plugin.toml expects it. For another computer, pass its Rust target, e.g.
#   ./build.sh x86_64-pc-windows-msvc
set -e
cd "$(dirname "$0")"
TARGET="${1:-$(rustc -vV | sed -n 's/^host: //p')}"
case "$TARGET" in
  x86_64-unknown-linux-gnu) OUT=bin/linux-x64/helper ;;
  aarch64-unknown-linux-gnu) OUT=bin/linux-arm64/helper ;;
  x86_64-pc-windows-msvc) OUT=bin/win-x64/helper.exe ;;
  aarch64-pc-windows-msvc) OUT=bin/win-arm64/helper.exe ;;
  x86_64-apple-darwin) OUT=bin/mac-x64/helper ;;
  aarch64-apple-darwin) OUT=bin/mac-arm64/helper ;;
  *) echo "no place for $TARGET in plugin.toml" >&2; exit 1 ;;
esac
TARGET_DIR="${CARGO_TARGET_DIR:-target}"
cargo build --release --target "$TARGET"
mkdir -p "$(dirname "$OUT")"
EXE=helper
case "$TARGET" in *windows*) EXE=helper.exe ;; esac
cp "$TARGET_DIR/$TARGET/release/$EXE" "$OUT"
ls -l "$OUT"
