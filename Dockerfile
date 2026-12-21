# Evlaar Rust server image (Unity and Ferrite) for the Pterodactyl-compatible panel.
# Debian 13: Ferrite linux-x64 needs glibc 2.38 (libferrite_tracy.so); Debian 12 has 2.36.

# Node runtime and the ws package for the wrapper's RCON client.
FROM node:22-trixie-slim AS node
WORKDIR /opt/egg
RUN npm install --omit=dev --no-audit --no-fund --no-package-lock ws@8

# keepstdio LD_PRELOAD shim (PREVENT_FD=1).
FROM debian:trixie-slim AS shim
RUN apt-get update \
    && apt-get install -y --no-install-recommends gcc libc6-dev \
    && rm -rf /var/lib/apt/lists/*
COPY shims/keepstdio.c /tmp/keepstdio.c
RUN gcc -shared -fPIC -O2 -Wall -o /tmp/libkeepstdio.so /tmp/keepstdio.c -ldl

FROM debian:trixie-slim
ENV DEBIAN_FRONTEND=noninteractive

# lib32gcc-s1/lib32stdc++6/libsdl2:i386: SteamCMD. libgdiplus: Rust map rendering on Unity.
# libicu76/libssl3t64: .NET runtime on Ferrite. util-linux: `script` for MONO_LOGGING.
RUN dpkg --add-architecture i386 \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates curl unzip tar iproute2 tzdata tini util-linux \
        lib32gcc-s1 lib32stdc++6 libsdl2-2.0-0:i386 libgdiplus libicu76 libssl3t64 \
    && rm -rf /var/lib/apt/lists/*

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /opt/egg/node_modules /node_modules
COPY --from=shim /tmp/libkeepstdio.so /usr/local/lib/libkeepstdio.so

RUN useradd -m -d /home/container -s /bin/bash container
USER container
ENV USER=container HOME=/home/container
WORKDIR /home/container

COPY entrypoint.js entrypoint-lib.js engine.js rollback.js wrapper.js wrapper-helpers.js /

# tini reaps zombies and passes SIGTERM to the entrypoint, which hands it to the
# wrapper so Rust can save through RCON before the container stops.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "/entrypoint.js"]
