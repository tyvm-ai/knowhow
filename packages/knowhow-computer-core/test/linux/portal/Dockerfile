# Portal e2e environment: headless GNOME Shell (mutter) + xdg-desktop-portal(-gnome) + pipewire + foot + wl-clipboard + node 24 + rust.
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 LC_ALL=C.UTF-8
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends \
      gnome-shell mutter xdg-desktop-portal xdg-desktop-portal-gnome pipewire wireplumber \
      gsettings-desktop-schemas adwaita-icon-theme libglib2.0-bin dbus dbus-x11 python3-dbusmock python3-gi gir1.2-glib-2.0 procps foot wl-clipboard \
      build-essential pkg-config curl ca-certificates xz-utils \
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
