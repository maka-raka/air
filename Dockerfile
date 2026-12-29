# AIR runtime image: the comment poller (default), the agent CLI and the
# deploy reporter. See docs/engineering/docker.md and ADR-0011.
#
#   docker build -t air .
#   docker compose up -d poller

# Versions of the Docker client tools in the runtime image (see below).
ARG DOCKER_VERSION=29.10.2
ARG COMPOSE_VERSION=5.8.1
ARG TARGETARCH

# Base image pinned by digest (ADR-0010); Dependabot bumps it. Keep the
# Node major in step with .nvmrc.
FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

# The contained queue starts agents with the Docker CLI and Compose plugin
# (ADR-0018). Static release binaries, pinned per architecture by SHA-256:
# Compose from its published checksums.txt; the Docker CLI archive has no
# published checksum, so its digest was recorded on first download. Bump
# both together with the versions below; only the queue gets the engine socket.
FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS docker-amd64
ARG DOCKER_VERSION COMPOSE_VERSION
ADD --checksum=sha256:6813af07af22b513006ef8c5a06ce9de8e19342274fdd300999ebd11ef5501d9 \
    https://download.docker.com/linux/static/stable/x86_64/docker-${DOCKER_VERSION}.tgz /tmp/docker.tgz
ADD --checksum=sha256:cf2713394ca63900da5d00e0be12045634cea93a504e1ab2f2ae24eed7f2d359 \
    https://github.com/docker/compose/releases/download/v${COMPOSE_VERSION}/docker-compose-linux-x86_64 /tmp/docker-compose

FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS docker-arm64
ARG DOCKER_VERSION COMPOSE_VERSION
ADD --checksum=sha256:99b00c61e432feedd1c723fb95c9d8b639e7d46948d527346764f467611d205f \
    https://download.docker.com/linux/static/stable/aarch64/docker-${DOCKER_VERSION}.tgz /tmp/docker.tgz
ADD --checksum=sha256:e169103deb35aa6633a78eca0a2a0658275d573dd689a33c839c71badfa00cce \
    https://github.com/docker/compose/releases/download/v${COMPOSE_VERSION}/docker-compose-linux-aarch64 /tmp/docker-compose

FROM docker-${TARGETARCH} AS docker-cli
# Only the client: no daemon, containerd or runc reach the runtime image.
RUN tar -xzf /tmp/docker.tgz -C /tmp docker/docker \
 && install -m 0755 /tmp/docker/docker /usr/local/bin/docker \
 && install -D -m 0755 /tmp/docker-compose /usr/local/lib/docker/cli-plugins/docker-compose

FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS runtime
ENV NODE_ENV=production \
    AIR_STATE_DIR=/var/lib/air
WORKDIR /opt/air
COPY --from=build /src/package.json ./
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/dist/src ./dist/src
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/lib/docker/cli-plugins /usr/local/lib/docker/cli-plugins
COPY templates ./templates
COPY .env.example ./
# The contained push broker verifies, imports and publishes agent bundles with
# git, over HTTPS to GitHub (ADR-0018).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git \
 && rm -rf /var/lib/apt/lists/* \
 && find dist -name '*.test.js' -delete \
 && mkdir -p /var/lib/air \
 && chown node:node /var/lib/air
USER node
VOLUME ["/var/lib/air"]
ENTRYPOINT ["node", "/opt/air/dist/src/delivery/composition/local.js"]
