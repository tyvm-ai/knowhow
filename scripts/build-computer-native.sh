#!/usr/bin/env bash
# Builds the native artifacts for @tyvm/knowhow-computer-core (.node addons) and
# @tyvm/knowhow-computer-host (bin/<platform>-<arch>/ executables) for every
# shipped platform, from an Apple Silicon Mac. Needs: rustup, docker, npx.
#
#   darwin-arm64 / darwin-x64 : native cargo (rustup targets)
#   linux-x64 / linux-arm64    : docker rust:1-bookworm (glibc 2.36 baseline)
#   win32-x64                  : docker messense/cargo-xwin (MSVC CRT/SDK via xwin)
#
# After each target builds, its artifacts are recorded in packages/knowhow-computer-{core,host}/
# native-manifest.json (sha256 + source hash). `npm publish` runs scripts/check-computer-native.mjs
# (prepublishOnly) and refuses stale/missing artifacts, so always rebuild through this script.
#
# Usage: scripts/build-computer-native.sh [target ...]
#   targets: darwin-arm64 darwin-x64 linux-x64 linux-arm64 win32-x64 (default: all)
#
# Targets whose core + host artifacts are already recorded in the manifests and were built
# from the current sources/version are skipped (a no-op rebuild would only churn builtAt and,
# for non-reproducible toolchains like MSVC, the binary checksum). Force with FORCE_NATIVE_BUILD=1.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CORE="$ROOT/packages/knowhow-computer-core"
HOST="$ROOT/packages/knowhow-computer-host"
MANIFEST="node $ROOT/scripts/check-computer-native.mjs"
TARGETS=("$@")
[ ${#TARGETS[@]} -eq 0 ] && TARGETS=(darwin-arm64 darwin-x64 linux-x64 linux-arm64 win32-x64)

# Extra apt packages for the linux docker builds (pkg-config + libxkbcommon for a Wayland keymap
# if the backend links it; harmless otherwise).
# libgtk-3-dev / libayatana-appindicator3-dev: the GTK3 GUI + tray helper `knowhow-computer-gui`
# (the host binary itself does NOT link them, so it still starts on headless machines).
LINUX_APT_PACKAGES="${LINUX_APT_PACKAGES:-pkg-config libxkbcommon-dev libgtk-3-dev libayatana-appindicator3-dev libxdo-dev}"

mac() { # $1=platform $2=rust triple
  rustup target add "$2" >/dev/null
  (cd "$CORE" && npx napi build --platform --release --target "$2")
  (cd "$HOST" && cargo build --release --target "$2")
  mkdir -p "$HOST/bin/$1"
  cp "$HOST/target/$2/release/knowhow-computer-host" "$HOST/bin/$1/"
}

linux() { # $1=platform $2=docker platform $3=napi suffix
  docker run --rm --platform "$2" -v "$ROOT/packages":/src \
    -v "knowhow-cargo-registry-${1}:/usr/local/cargo/registry" \
    -e CARGO_TARGET_DIR=/tmp/t -e LINUX_APT_PACKAGES="$LINUX_APT_PACKAGES" rust:1-bookworm bash -ec "
      # System -dev packages needed by the linux backends (X11/Wayland). Add here if a backend's
      # Cargo deps need a C library; the .node must still not hard-require it at load time.
      apt-get update -qq && apt-get install -y -qq --no-install-recommends $LINUX_APT_PACKAGES >/dev/null
      cd /src/knowhow-computer-core && cargo build --release
      cp /tmp/t/release/libknowhow_computer_core.so knowhow-computer-core.$3.node
      cd /src/knowhow-computer-host && cargo build --release
      mkdir -p bin/$1 && cp /tmp/t/release/knowhow-computer-host bin/$1/
      # GTK helper: a separate invocation so the host binary above stays free of libgtk.
      cargo build --release --features gtk-helper --bin knowhow-computer-gui
      cp /tmp/t/release/knowhow-computer-gui bin/$1/"
}

windows() {
  # llvm-mt stands in for mt.exe (needed for the embedded app manifest, see build.rs).
  docker run --rm --platform linux/amd64 -v "$ROOT/packages":/src \
    -v knowhow-cargo-registry-win:/usr/local/cargo/registry \
    -e CARGO_TARGET_DIR=/tmp/t messense/cargo-xwin bash -ec '
      rustup toolchain install stable --profile minimal -t x86_64-pc-windows-msvc >/dev/null 2>&1
      rustup default stable >/dev/null
      mkdir -p /tmp/mt && ln -sf "$(command -v llvm-mt)" /tmp/mt/mt.exe && export PATH=/tmp/mt:$PATH
      T=x86_64-pc-windows-msvc
      cd /src/knowhow-computer-core && cargo xwin build --release --target $T
      cp /tmp/t/$T/release/knowhow_computer_core.dll knowhow-computer-core.win32-x64-msvc.node
      cd /src/knowhow-computer-host && cargo xwin build --release --target $T
      mkdir -p bin/win32-x64 && cp /tmp/t/$T/release/knowhow-computer-host.exe bin/win32-x64/'
}

for t in "${TARGETS[@]}"; do
  if [ "${FORCE_NATIVE_BUILD:-0}" != "1" ] && $MANIFEST fresh "$t"; then
    echo "==> $t: up to date (sources unchanged since last recorded build), skipping. FORCE_NATIVE_BUILD=1 to rebuild."
    continue
  fi
  echo "==> $t"
  case "$t" in
    darwin-arm64) mac darwin-arm64 aarch64-apple-darwin ;;
    darwin-x64)   mac darwin-x64 x86_64-apple-darwin ;;
    linux-x64)    linux linux-x64 linux/amd64 linux-x64-gnu ;;
    linux-arm64)  linux linux-arm64 linux/arm64 linux-arm64-gnu ;;
    win32-x64)    windows ;;
    *) echo "unknown target $t" >&2; exit 1 ;;
  esac
  # Record sha256 + source hash so the prepublishOnly guard can tell fresh from stale.
  $MANIFEST record core "$t"
  $MANIFEST record host "$t"
done

echo "==> artifacts"
file "$CORE"/*.node "$HOST"/bin/*/*
