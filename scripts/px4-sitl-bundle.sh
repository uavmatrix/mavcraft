#!/usr/bin/env bash
# Build the PX4 SITL archive the Simulator drawer downloads for PX4 frames
# (crates/mavcraft-firmware/src/px4_sitl.rs), for the computer this runs on.
# PX4 publishes no SITL builds, so .github/workflows/px4-sitl.yml runs this on
# each platform and attaches the archives to the px4-sitl-<version> release.
#
#   scripts/px4-sitl-bundle.sh <out dir>
#
# The archive holds bin/ (px4, its px4-<module> links and px4-alias.sh, and on
# Linux mavcraft-px4-sitl, which runs it in WSL for Windows) and etc/ (start-up
# scripts and airframes). PX4's own SIH simulator flies the vehicle, so
# nothing else is needed. Needs git, cmake, ninja, a C++ compiler, python3
# and, on Linux, cargo.
set -euo pipefail

OUT=${1:?out dir}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
VERSION=$(sed -n 's/^pub const VERSION: &str = "\(v[^"]*\)";/\1/p' "$ROOT/crates/mavcraft-firmware/src/px4_sitl.rs")
[ -n "$VERSION" ] || { echo "no VERSION in px4_sitl.rs" >&2; exit 1; }

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) PLATFORM=linux-x64 ;;
  Linux-aarch64) PLATFORM=linux-arm64 ;;
  Darwin-arm64) PLATFORM=macos-arm64 ;;
  Darwin-x86_64) PLATFORM=macos-x64 ;;
  *) echo "no PX4 SITL archive for $(uname -s) $(uname -m)" >&2; exit 1 ;;
esac
NAME="px4-sitl-$VERSION-$PLATFORM"
WORK=${PX4_SRC_DIR:-$(mktemp -d)}
SRC="$WORK/PX4-Autopilot"
echo "Building $NAME in $WORK"

if [ ! -d "$SRC/.git" ]; then
  git clone --depth 1 --branch "$VERSION" --recursive --shallow-submodules \
    https://github.com/PX4/PX4-Autopilot.git "$SRC"
fi
# Fixes from PX4's main branch that the release lacks and the simulator needs
# (scripts/px4-sitl-patches/<version>/, each says what it fixes). Skipped when
# already applied, so a reused PX4_SRC_DIR builds again.
for p in "$ROOT/scripts/px4-sitl-patches/$VERSION"/*.patch; do
  [ -e "$p" ] || continue
  if git -C "$SRC" apply --check -R "$p" 2>/dev/null; then continue; fi
  git -C "$SRC" apply "$p"
  echo "Applied $(basename "$p")"
done
# PX4's version header looks for a NuttX tag, which a shallow clone lacks.
git -C "$SRC/platforms/nuttx/NuttX/nuttx" tag nuttx-11.0.0 2>/dev/null || true

# Only what the SITL build needs (empy must stay below 4).
if ! python3 -c 'import em, genmsg, kconfiglib, jsonschema, jinja2, yaml, packaging, numpy, toml' 2>/dev/null; then
  python3 -m pip install --quiet 'empy>=3.3,<4' pyros-genmsg kconfiglib jsonschema \
    future jinja2 pyyaml packaging numpy toml lark
fi

# Some of PX4's submodules ask for an old CMake; CMake 4 refuses unless told.
export CMAKE_POLICY_VERSION_MINIMUM=3.5
make -C "$SRC" px4_sitl_default

BUILD="$SRC/build/px4_sitl_default"
STAGE="$WORK/$NAME"
rm -rf "$STAGE"
mkdir -p "$STAGE/bin"
# px4 and its module commands (links to px4) and alias file; no plugins.
cp -a "$BUILD/bin/px4" "$BUILD"/bin/px4-* "$STAGE/bin/"
cp -a "$BUILD/etc" "$STAGE/etc"
strip "$STAGE/bin/px4" 2>/dev/null || strip -x "$STAGE/bin/px4"

if [ "$(uname -s)" = Linux ]; then
  cargo build --release --manifest-path "$ROOT/Cargo.toml" -p mavcraft-firmware --bin mavcraft-px4-sitl
  cp "$ROOT/target/release/mavcraft-px4-sitl" "$STAGE/bin/"
  strip "$STAGE/bin/mavcraft-px4-sitl"
fi
printf '%s\n' "$VERSION" > "$STAGE/VERSION"

mkdir -p "$OUT"
COPYFILE_DISABLE=1 tar -C "$STAGE" -czf "$OUT/$NAME.tar.gz" .
(cd "$OUT" && if command -v sha256sum >/dev/null; then sha256sum "$NAME.tar.gz"; else shasum -a 256 "$NAME.tar.gz"; fi > "$NAME.tar.gz.sha256")
echo "PX4_SITL_BUNDLE=$STAGE"
ls -l "$OUT"
