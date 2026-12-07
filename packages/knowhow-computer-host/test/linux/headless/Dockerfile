# Headless e2e environment: NO GTK, NO X, NO Wayland — just node. Proves the host (and a helper that
# cannot load libgtk) degrade gracefully on a bare server image.
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 LC_ALL=C.UTF-8
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends curl ca-certificates xz-utils procps \
    && rm -rf /var/lib/apt/lists/*
ARG NODE_VERSION=24.11.0
RUN set -eu; \
    case "$(uname -m)" in x86_64) NA=x64;; aarch64) NA=arm64;; *) echo "unsupported arch" >&2; exit 1;; esac; \
    curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NA}.tar.xz" | tar -xJ -C /usr/local --strip-components=1; \
    node --version
WORKDIR /src
