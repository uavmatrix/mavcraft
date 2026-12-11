#!/usr/bin/env bash
# Upload one signed update file to the UAVmatrix Store (unpublished until
# the release workflow publishes this platform).
#
#   scripts/publish-update.sh <platform> <file> <version> <channel>
#
# platform: windows-x86_64, linux-x86_64-appimage, linux-x86_64-deb, darwin-universal,
#           darwin-universal-dmg (installer for download links, not signed),
#           android-aarch64-apk (signed by Android's own key, no updater signature)
# Needs STORE_URL and MAVCRAFT_STORE_UPLOAD_TOKEN. Signs the file with
# TAURI_SIGNING_PRIVATE_KEY when the bundler left no .sig next to it.
set -euo pipefail

platform="$1" version="$3" channel="$4"
file="$(cd "$(dirname "$2")" && pwd)/$(basename "$2")"
: "${STORE_URL:?}" "${MAVCRAFT_STORE_UPLOAD_TOKEN:?}"

# The .dmg is only a first-install download, and Android checks the APK's own
# signature: no updater signature for either.
if [[ "$platform" == *-dmg || "$platform" == *-apk ]]; then
  sig=""
else
  if [ ! -f "$file.sig" ]; then
    (cd "$(dirname "$0")/../app" && npx tauri signer sign "$file")
  fi
  sig="$(tr -d '\r\n' < "$file.sig")"
fi

# Store file name: no spaces, and the version in it (the macOS bundle has none).
base="$(basename "$file" | tr ' ' '-')"
case "$base" in
  *"$version"*) name="$base" ;;
  *.app.tar.gz) name="${base%.app.tar.gz}_${version}_universal.app.tar.gz" ;;
  *) name="${version}_$base" ;;
esac

echo "Uploading $name for $platform ($channel $version)"
# HTTP/1.1: large bodies through the Store's CDN broke HTTP/2 streams
# ("PROTOCOL_ERROR", v0.2.9 AppImage). Retries are spaced out so a slow
# origin (524) or a dropped stream gets a few real chances.
curl --http1.1 --fail-with-body --retry 5 --retry-all-errors --retry-delay 15 -sS -X PUT \
  -H "Authorization: Bearer $MAVCRAFT_STORE_UPLOAD_TOKEN" \
  -H "X-Update-Signature: $sig" \
  -H "Content-Type: application/octet-stream" \
  --upload-file "$file" \
  "$STORE_URL/api/updates/mavcraft/upload?channel=$channel&platform=$platform&version=$version&file=$name"
echo
