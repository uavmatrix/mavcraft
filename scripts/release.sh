#!/usr/bin/env bash
# Cut a release: set the version everywhere, commit, and make an annotated tag.
#
#   scripts/release.sh 0.2.0            # stable
#   scripts/release.sh 0.2.0-beta.1     # beta
#
# The tag message (your editor opens) becomes the release notes in the app,
# on top of GitHub's generated list of changes. Then push:
#   git push origin main v0.2.0
set -euo pipefail

version="${1:?usage: scripts/release.sh <version>}"
if ! [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]]; then
  echo "Version must look like 1.2.3 or 1.2.3-beta.1" >&2
  exit 1
fi
cd "$(dirname "$0")/.."
if [ -n "$(git status --porcelain)" ]; then
  echo "Commit or stash your changes first." >&2
  exit 1
fi
if git rev-parse -q --verify "refs/tags/v$version" >/dev/null; then
  echo "Tag v$version already exists." >&2
  exit 1
fi

# Root Cargo.toml: the workspace version is the app's version.
V="$version" perl -0pi -e 's/^version = ".*?"/version = "$ENV{V}"/m' Cargo.toml
(cd app && npm version "$version" --no-git-tag-version --allow-same-version >/dev/null)
cargo update --workspace --offline -q 2>/dev/null || cargo update --workspace -q

git add Cargo.toml Cargo.lock app/package.json app/package-lock.json
git commit -q -m "Release v$version"
git tag -a "v$version" -e -m "v$version"
echo "Tagged v$version. Push with: git push origin HEAD v$version"
