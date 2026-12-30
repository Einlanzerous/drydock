# Prod shell image: Vite build served as static files by nginx (DRY-19).
# Build context is the REPO ROOT (bun workspace), not shell/:
#   docker build -f shell/Dockerfile -t ghcr.io/einlanzerous/drydock/shell .
FROM oven/bun:1.3-alpine@sha256:5acc90a93e91ff07bf72aa90a7c9f0fa189765aec90b47bdbf2152d2196383c0 AS build
# Have the SBOM scan read this stage too (SERV-554). The final image holds only
# the built bundle, so scanning it alone would miss every package compiled in.
ARG BUILDKIT_SBOM_SCAN_STAGE=true
# vue-tsc must run under real Node — under bun's node-shebang shim it fails to
# resolve .vue modules. Matches the host setup (bun manages, node executes).
RUN apk add --no-cache nodejs
WORKDIR /app
# Workspace manifests first so installs layer-cache across source edits.
# --ignore-scripts skips the root postinstall (node-pty native build — daemon
# only, needs node-gyp; irrelevant to the shell bundle).
COPY package.json bun.lock ./
COPY daemon/package.json daemon/
COPY shell/package.json shell/
RUN bun install --frozen-lockfile --ignore-scripts
COPY shell/ shell/
RUN bun run --filter '@drydock/shell' build

FROM nginx:1.30-alpine@sha256:83cc137be6094da4a311e2882a048eb15d463ff06250f4c05dd611d27468bdce
COPY shell/docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY shell/docker/20-drydock-config.sh /docker-entrypoint.d/20-drydock-config.sh
RUN chmod +x /docker-entrypoint.d/20-drydock-config.sh
COPY --from=build /app/shell/dist /usr/share/nginx/html
