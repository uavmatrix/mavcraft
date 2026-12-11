#!/usr/bin/env bash
# Runs inside reactivecircus/android-emulator-runner (android.yml): installs the
# x86_64 test APK, starts ArduCopter SITL and a test video stream on the host,
# and drives the app with android_smoke.mjs.
set -euo pipefail
set -x
APK="$1"
OUT="${2:-$RUNNER_TEMP/android-smoke}"
PKG=com.uavmatrix.oxide
mkdir -p "$OUT"

# SITL on the host: the emulator reaches it at 10.0.2.2.
(cd "$RUNNER_TEMP" && "$HOME/sitl/arducopter" --model + --speedup 1 --defaults "$HOME/sitl/copter.parm" -I0 --home -35.363261,149.165230,584,353 >"$OUT/sitl.log" 2>&1 &)

# Test stream into the emulator: RTP/H.264 to host UDP 5600, redirected to the emulator's UDP 5600.
adb emu redir add udp:5600:5600 || true
(gst-launch-1.0 -q videotestsrc is-live=true pattern=ball ! video/x-raw,width=1280,height=720,framerate=30/1 ! clockoverlay ! \
  x264enc tune=zerolatency speed-preset=ultrafast key-int-max=30 bitrate=2500 ! rtph264pay config-interval=1 pt=96 ! \
  udpsink host=127.0.0.1 port=5600 >"$OUT/gst.log" 2>&1 &) || true

adb install -r "$APK"
adb logcat -c || true
(adb logcat >"$OUT/logcat.txt" 2>&1 &)
adb shell am start -n "$PKG/.MainActivity"
echo "launched; waiting for the WebView"

# The WebView's DevTools socket (debug builds only).
SOCK=""
for _ in $(seq 1 60); do
  SOCK=$(adb shell cat /proc/net/unix | grep -o 'webview_devtools_remote_[0-9]*' | head -1 || true)
  [ -n "$SOCK" ] && break
  sleep 2
done
[ -n "$SOCK" ] || { echo "no WebView DevTools socket"; exit 1; }
adb forward tcp:9222 "localabstract:$SOCK"
for _ in $(seq 1 30); do curl -sf http://127.0.0.1:9222/json/version >/dev/null && break; sleep 2; done

rc=0
timeout 600 node app/e2e/android_smoke.mjs http://127.0.0.1:9222 "$OUT" || rc=$?
# The artifact is hard to reach from some places: the app's own log lines go to the job log too.
grep -iE "mavcraft|RustStdoutStderr|chromium.*(error|fatal)|AndroidRuntime" "$OUT/logcat.txt" | tail -80 || true
exit $rc
