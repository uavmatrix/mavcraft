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
# Left running, these keep the job's output open and the step hangs until its timeout.
trap 'pkill arducopter || true; pkill gst-launch || true' EXIT

# SITL on the host: the emulator reaches it at 10.0.2.2.
(cd "$RUNNER_TEMP" && "$HOME/sitl/arducopter" --model + --speedup 1 --defaults "$HOME/sitl/copter.parm" -I0 --home -35.363261,149.165230,584,353 >"$OUT/sitl.log" 2>&1 &)

# Test stream into the emulator: RTP/H.264 to host UDP 5600, redirected to the emulator's UDP 5600.
adb emu redir add udp:5600:5600 || true
(gst-launch-1.0 -q videotestsrc is-live=true pattern=ball ! video/x-raw,width=1280,height=720,framerate=30/1 ! clockoverlay ! \
  x264enc tune=zerolatency speed-preset=ultrafast key-int-max=30 bitrate=2500 ! rtph264pay config-interval=1 pt=96 ! \
  udpsink host=127.0.0.1 port=5600 >"$OUT/gst.log" 2>&1 &) || true

# The system of a new emulator can crash and restart for a while after it says it has
# booted. That breaks an install, or loses the app right after it.
system_pid() { adb shell pidof system_server 2>/dev/null | tr -d '\r'; }
steady() { # the system runs, and is the same one 30 s later
  local before
  before=$(system_pid) || true
  sleep 30
  [ -n "$before" ] && [ "$before" = "$(system_pid)" ]
}
sdk=$(adb shell getprop ro.build.version.sdk | tr -d '\r')
# On Android 17 the display service crashes while it samples the screen behind the
# gesture bar (an assertion in the emulator's own graphics code). Buttons need no sampling.
three_buttons() {
  [ "$sdk" -ge 37 ] || return 0
  adb shell cmd overlay enable-exclusive --category com.android.internal.systemui.navbar.threebutton || true
}
installed=
for _ in $(seq 1 6); do
  three_buttons
  if steady && adb install -r "$APK" && steady && adb shell pm path "$PKG"; then installed=1; break; fi
  adb logcat -d -b crash -t 60 || true
done
if [ -z "$installed" ]; then
  adb logcat -d -b system,main -t 3000 '*:E' | tail -200 || true
  echo "could not install the app" >&2
  exit 1
fi
adb logcat -c || true
# Android's own hint about full screen apps would cover the pictures.
adb shell settings put secure immersive_mode_confirmations confirmed || true
(adb logcat >"$OUT/logcat.txt" 2>&1 &)
# Started by a link, as from a web page: android_smoke.mjs checks where it ends up.
adb shell am start -n "$PKG/.MainActivity" -a android.intent.action.VIEW -d "uavcast-link:$(printf 'a1%.0s' $(seq 32))"
echo "launched; waiting for the WebView"

# Android 17 blocks the local network (SITL and the video here) until it is allowed:
# the app must ask by itself, then the test allows it the way the dialog does.
if [ "$sdk" -ge 37 ]; then
  asked=""
  for _ in $(seq 1 30); do
    adb shell dumpsys activity activities | grep GrantPermissionsActivity > /dev/null && { asked=1; break; }
    sleep 2
  done
  adb exec-out screencap -p > "$OUT/local-network.png" || true
  [ -n "$asked" ] || { echo "the app did not ask for the local network permission"; exit 1; }
  adb shell pm grant "$PKG" android.permission.ACCESS_LOCAL_NETWORK
  adb shell input keyevent KEYCODE_BACK
fi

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
export VIDEO=0
timeout 600 node app/e2e/android_smoke.mjs http://127.0.0.1:9222 "$OUT" "$PKG" || rc=$?
# The artifact is hard to reach from some places: the app's own log lines go to the job log too.
grep -iE "mavcraft|RustStdoutStderr|chromium.*(error|fatal)|AndroidRuntime" "$OUT/logcat.txt" | tail -80 || true
set +x
for f in 2b-location-asked 2c-location; do
  [ -f "$OUT/$f.png" ] && convert "$OUT/$f.png" -resize 1400x1400 -quality 70 "$OUT/$f.jpg" && base64 -w 3000 "$OUT/$f.jpg" | sed "s/^/IMG:$f:/"
done
exit $rc
