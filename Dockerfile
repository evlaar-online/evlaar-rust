# Ferrite's linux-x64 build needs glibc 2.38. Debian 13 has glibc 2.41.
# Startup scripts are vendored in vendor/startup. See vendor/startup/UPSTREAM.
FROM debian:trixie-slim AS keepstdio

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
	&& apt-get install -y --no-install-recommends gcc libc6-dev \
	&& rm -rf /var/lib/apt/lists/*

COPY vendor/startup/shims/keepstdio.c /tmp/keepstdio.c
RUN gcc -shared -fPIC -O2 -o /libkeepstdio.so /tmp/keepstdio.c -ldl

FROM debian:trixie-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN dpkg --add-architecture i386 \
	&& apt-get update \
	&& apt-get install -y --no-install-recommends \
		ca-certificates \
		curl \
		unzip \
		jq \
		tzdata \
		iproute2 \
		util-linux \
		lib32gcc-s1 \
		lib32stdc++6 \
		libgdiplus \
		libsdl2-2.0-0:i386 \
	&& rm -rf /var/lib/apt/lists/*

ARG NODE_VERSION=20.20.2
RUN curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.gz" \
		| tar -xz -C /usr/local --strip-components=1 \
	&& node --version

COPY --from=keepstdio /libkeepstdio.so /usr/local/lib/libkeepstdio.so

# ws 8.21.0 is the release the snapshotted image carried. Skip optional native peers.
RUN mkdir -p /tmp/ws \
	&& npm install --prefix /tmp/ws --omit=dev --omit=optional --no-fund --no-audit ws@8.21.0 \
	&& mkdir -p /node_modules \
	&& cp -a /tmp/ws/node_modules/ws /node_modules/ws \
	&& rm -rf /tmp/ws

COPY vendor/startup/entrypoint.js /entrypoint.js
COPY vendor/startup/js /js

COPY wrapper.js /wrapper.js
COPY wrapper-helpers.js /wrapper-helpers.js
COPY engine.js /engine.js
COPY engine-preload.js /engine-preload.js

RUN useradd -d /home/container -m container
USER container
ENV USER=container HOME=/home/container
WORKDIR /home/container

CMD ["node", "/engine-preload.js"]
