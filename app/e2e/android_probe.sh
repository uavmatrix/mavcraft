#!/usr/bin/env bash
set -uo pipefail
APK="$1"; OUT="$2"; PKG=com.uavmatrix.oxide
mkdir -p "$OUT"
(cd "$RUNNER_TEMP" && "$HOME/sitl/arducopter" --model + --speedup 1 --defaults "$HOME/sitl/copter.parm" -I0 --home -35.363261,149.165230,584,353 >"$OUT/sitl.log" 2>&1 &)
adb emu redir add udp:5600:5600 || true
(gst-launch-1.0 -q videotestsrc is-live=true pattern=ball ! video/x-raw,width=1280,height=720,framerate=15/1 ! clockoverlay ! x264enc tune=zerolatency speed-preset=ultrafast key-int-max=30 bitrate=1500 ! rtph264pay config-interval=1 pt=96 ! udpsink host=127.0.0.1 port=5600 >"$OUT/gst.log" 2>&1 &) || true
adb install -r "$APK"
(adb logcat >"$OUT/logcat.txt" 2>&1 &)
adb shell cmd overlay list | grep -i cutout
adb shell settings put secure immersive_mode_confirmations confirmed
adb shell settings put secure show_ime_with_hard_keyboard 1
timeout 1200 node app/e2e/android_probe.mjs "$OUT"
grep -iE "mavcraft|RustStdoutStderr|AndroidRuntime|console" "$OUT/logcat.txt" | tail -60 | cut -c1-300 || true
exit 0
