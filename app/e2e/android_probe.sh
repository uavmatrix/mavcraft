#!/usr/bin/env bash
set -uo pipefail
APK="$1"; OUT="$2"; PKG=com.uavmatrix.oxide
mkdir -p "$OUT"
adb install -r "$APK"
(adb logcat >"$OUT/logcat.txt" 2>&1 &)
adb shell cmd overlay list | grep -i cutout
adb shell settings put secure immersive_mode_confirmations confirmed
adb shell settings put secure show_ime_with_hard_keyboard 1
timeout 1200 node app/e2e/android_probe.mjs "$OUT"
grep -iE "mavcraft|RustStdoutStderr|AndroidRuntime|console" "$OUT/logcat.txt" | tail -60 | cut -c1-300 || true
exit 0
