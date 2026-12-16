#!/usr/bin/env bash
# Upload one signed update file to the UAVmatrix Store (unpublished until
# the release workflow publishes this platform).
#
#   scripts/publish-update.sh <platform> <file> <version> <channel>
#
# platform: windows-x86_64, windows-aarch64, linux-x86_64-appimage, linux-x86_64-deb,
#           linux-aarch64-appimage, linux-aarch64-deb, darwin-universal,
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

url="$STORE_URL/api/updates/mavcraft/upload"
query="channel=$channel&platform=$platform&version=$version&file=$name"
auth=(-H "Authorization: Bearer $MAVCRAFT_STORE_UPLOAD_TOKEN")

# Big files go up in parts. Cloudflare in front of the Store answers 524 when
# one request runs past 100 s and refuses bodies over 100 MB, and the Linux
# AppImage is ~100 MB: as one PUT it failed all 6 tries in v0.2.13 and
# v0.2.21. Each part is its own short request, and re-sending a part replaces
# it on the Store, so retries are safe. Against a Store without part support
# (GET doesn't answer parts:true) this falls back to one PUT.
part_bytes=$((16 * 1024 * 1024))
size="$(wc -c < "$file" | tr -d ' ')"
use_parts=false
if [ "$size" -gt "$part_bytes" ]; then
  probe="$(curl -sS --retry 3 --retry-all-errors --retry-delay 5 "${auth[@]}" "$url" 2>/dev/null || true)"
  if [ "$(jq -r '.parts // false' <<<"$probe" 2>/dev/null)" = true ]; then
    use_parts=true
    max="$(jq -r '.maxPartBytes // 0' <<<"$probe")"
    if [ "$max" -gt 0 ] && [ "$max" -lt "$part_bytes" ]; then part_bytes="$max"; fi
  else
    echo "::warning::The Store does not take uploads in parts; sending $name as one request"
  fi
fi

put() { # <body file> [extra query]
  curl --http1.1 --fail-with-body --retry 5 --retry-all-errors --retry-delay 15 -sS -X PUT \
    "${auth[@]}" \
    -H "X-Update-Signature: $sig" \
    -H "Content-Type: application/octet-stream" \
    --upload-file "$1" \
    "$url?$query${2:-}"
}

if [ "$use_parts" != true ]; then
  echo "Uploading $name for $platform ($channel $version)"
  # HTTP/1.1: large bodies through the Store's CDN broke HTTP/2 streams
  # ("PROTOCOL_ERROR", v0.2.9 AppImage). Retries are spaced out so a slow
  # origin (524) or a dropped stream gets a few real chances.
  put "$file"
  echo
  exit 0
fi

dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
# Suffixes aaa, aab, ... sort in order; plain options so macOS split works too.
split -b "$part_bytes" -a 3 "$file" "$dir/part."
parts=("$dir"/part.*)
count="${#parts[@]}"
echo "Uploading $name for $platform ($channel $version) in $count parts"

# The last part puts the file together on the Store. If its answer is lost
# after the Store already finished, a retry finds the parts gone (409), so
# the whole set is sent again under a new id, a few times at most.
for attempt in 1 2 3; do
  id="mc-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
  for i in "${!parts[@]}"; do
    [ "$i" -eq $((count - 1)) ] && break
    put "${parts[$i]}" "&upload=$id&part=$i&parts=$count" > /dev/null
    echo "  part $((i + 1))/$count sent"
  done
  if put "${parts[$((count - 1))]}" "&upload=$id&part=$((count - 1))&parts=$count"; then
    echo
    exit 0
  fi
  echo "::warning::The last part of $name was not accepted (try $attempt of 3); sending all parts again"
done
exit 1
