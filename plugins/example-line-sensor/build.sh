#!/bin/sh
# Builds driver.wasm from src/lib.rs. Needs the target once:
#   rustup target add wasm32-unknown-unknown
set -e
cd "$(dirname "$0")"
TARGET_DIR="${CARGO_TARGET_DIR:-target}"
cargo build --release --target wasm32-unknown-unknown
cp "$TARGET_DIR/wasm32-unknown-unknown/release/example_line_sensor.wasm" driver.wasm
ls -l driver.wasm
