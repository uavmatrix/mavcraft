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

# The camera permission dialog: it must appear (the request reaches Android).
# uiautomator can't read a screen that keeps redrawing (the map), so the
# permission is granted from the shell and the dialog closed with Back; the
# plugin then reads the granted state.
for _ in $(seq 1 30); do
  [ -f "$OUT/perm-done" ] && break
  if adb shell dumpsys activity activities | grep -q "GrantPermissionsActivity"; then
    echo "permission dialog shown"
    touch "$OUT/dialog-shown"
    adb exec-out screencap -p >"$OUT/permission-dialog.png" || true
    adb shell pm grant "$PKG" android.permission.CAMERA
    sleep 1
    adb shell input keyevent KEYCODE_BACK
    break
  fi
  sleep 2
done
[ -f "$OUT/dialog-shown" ] || echo "NO PERMISSION DIALOG"
rc=0
wait $NODE || rc=$?
[ -f "$OUT/dialog-shown" ] || rc=1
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
