# Host Wayland e2e environment: headless sway + XWayland + wtype + grim + dbus (+ python mock portal) + GTK3 dev libs
# + node 24 + rust (multi-arch: amd64/arm64).
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 LC_ALL=C.UTF-8
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends \
      sway foot wtype grim xwayland xterm xdotool x11-utils imagemagick wmctrl \
      dbus dbus-x11 libglib2.0-bin python3-dbus python3-gi procps \
      build-essential pkg-config curl ca-certificates xz-utils \
      libxkbcommon-dev libgtk-3-dev libayatana-appindicator3-dev libxdo-dev \
    && rm -rf /var/lib/apt/lists/*
ARG NODE_VERSION=24.11.0
RUN set -eu; \
    case "$(uname -m)" in x86_64) NA=x64;; aarch64) NA=arm64;; *) echo "unsupported arch" >&2; exit 1;; esac; \
    curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NA}.tar.xz" | tar -xJ -C /usr/local --strip-components=1; \
    node --version
ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PATH=/usr/local/cargo/bin:$PATH
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable \
    && rustc --version
WORKDIR /src
