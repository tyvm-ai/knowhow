#!/usr/bin/env bash
# Download the binaries built by the `computer-native` GitHub workflow
# (build-artifacts job) and drop them into the package dirs, merging the
# per-target manifest entries into native-manifest.json.
#
#   gh workflow run computer-native.yml            # dispatch (build_artifacts defaults to true)
#   gh run list --workflow computer-native.yml     # find the run id
#   scripts/fetch-computer-native-artifacts.sh <run-id> [target ...]
#   node scripts/check-computer-native.mjs all     # verify, then npm publish
#
# The check only passes if the CI checkout had the SAME sources as your working
# tree (the manifest's source hash), so push/commit your changes before dispatching.
set -euo pipefail

RUN_ID="${1:-}"
[ -z "$RUN_ID" ] && { echo "usage: $0 <run-id> [target ...]" >&2; exit 2; }
shift || true
TARGETS=("$@")
[ ${#TARGETS[@]} -eq 0 ] && TARGETS=(darwin-arm64 darwin-x64 linux-x64 linux-arm64 win32-x64)

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CORE="$ROOT/packages/knowhow-computer-core"
HOST="$ROOT/packages/knowhow-computer-host"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

for t in "${TARGETS[@]}"; do
  echo "==> $t (run $RUN_ID)"
  gh run download "$RUN_ID" -n "computer-native-$t" -D "$TMP/$t"
  # artifact layout mirrors the common path prefix: find the files instead of assuming it
  node_file="$(find "$TMP/$t" -name '*.node' | head -n1)"
  [ -n "$node_file" ] || { echo "no .node in artifact for $t" >&2; exit 1; }
  cp "$node_file" "$CORE/"
  mkdir -p "$HOST/bin/$t"
  find "$TMP/$t" -path "*bin/$t/*" -type f -exec cp {} "$HOST/bin/$t/" \;
  chmod +x "$HOST/bin/$t"/* 2>/dev/null || true
  # Both manifests share a file name: tell them apart by their "package" field.
  for m in $(find "$TMP/$t" -name native-manifest.json); do
    pkg="$(node -p "require('$m').package")"
    case "$pkg" in
      *computer-core) node "$ROOT/scripts/check-computer-native.mjs" merge core "$m" ;;
      *computer-host) node "$ROOT/scripts/check-computer-native.mjs" merge host "$m" ;;
    esac
  done
done

echo "==> done. Verify with: node scripts/check-computer-native.mjs all"
