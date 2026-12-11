#!/usr/bin/env bash
# Runs inside reactivecircus/android-emulator-runner (android.yml, "qr" job):
# installs the APK, opens the QR scanner through android_qr.mjs, answers the
# camera permission dialog and fails if the app crashes. Prints the crash.
set -uo pipefail
APK="$1"
OUT="${2:-$RUNNER_TEMP/android-qr}"
PKG=com.uavmatrix.oxide
mkdir -p "$OUT"

adb install -r "$APK" || exit 1
adb logcat -c || true
(adb logcat -b main,system,crash >"$OUT/logcat.txt" 2>&1 &)
adb shell am start -n "$PKG/.MainActivity"

SOCK=""
for _ in $(seq 1 60); do
  SOCK=$(adb shell cat /proc/net/unix | grep -o 'webview_devtools_remote_[0-9]*' | head -1 || true)
  [ -n "$SOCK" ] && break
  sleep 2
done
[ -n "$SOCK" ] || { echo "no WebView DevTools socket"; tail -100 "$OUT/logcat.txt"; exit 1; }
adb forward tcp:9222 "localabstract:$SOCK"
for _ in $(seq 1 30); do curl -sf http://127.0.0.1:9222/json/version >/dev/null && break; sleep 2; done

timeout 300 node app/e2e/android_qr.mjs http://127.0.0.1:9222 "$OUT" &
NODE=$!

# Answer the camera permission dialog ("While using the app" / "Allow").
for _ in $(seq 1 30); do
  [ -f "$OUT/perm-done" ] && break
  adb shell uiautomator dump /sdcard/ui.xml >/dev/null 2>&1 || true
  xml=$(adb shell cat /sdcard/ui.xml 2>/dev/null || true)
  b=$(echo "$xml" | grep -oE 'text="(While using the app|Allow|Only this time)"[^>]*bounds="\[[0-9]+,[0-9]+\]\[[0-9]+,[0-9]+\]"' | head -1 | grep -oE '\[[0-9]+,[0-9]+\]\[[0-9]+,[0-9]+\]' || true)
  if [ -n "$b" ]; then
    read -r x1 y1 x2 y2 <<<"$(echo "$b" | tr -c '0-9' ' ')"
    echo "permission dialog: tapping $b"
    adb shell input tap $(((x1 + x2) / 2)) $(((y1 + y2) / 2))
  fi
  sleep 2
done

rc=0
wait $NODE || rc=$?
adb exec-out screencap -p >"$OUT/end.png" || true
if ! adb shell pidof "$PKG" >/dev/null; then
  echo "APP PROCESS IS GONE"
  rc=1
fi
echo "---- crash buffer ----"
adb logcat -d -b crash | head -150 || true
echo "---- app, crash and process lines ----"
grep -E "FATAL|Fatal signal|Abort message|panicked|RustStdoutStderr|Tauri|mavcraft|com\.uavmatrix\.oxide|E AndroidRuntime|Caused by|ActivityManager: (Process|Killing|Force)|DEBUG   :|BarcodeScanner|app\.tauri" "$OUT/logcat.txt" | grep -v cr_VideoCapture | head -200 || true
exit $rc
