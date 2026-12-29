# Project Hail container image: one image for every role (ingest, worker, tick, gc).
# The role is chosen by the command; see docs/deployment.md.
#
# Build:  docker build -t hail .
# Check:  docker run --rm hail --version
#
# No secret is baked in. Configuration and credentials arrive at run time
# through environment variables or mounted files.

# Base image pinned by digest (multi-platform index for node:24-bookworm-slim).
# To update: docker buildx imagetools inspect node:24-bookworm-slim
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

# --- deps: production dependencies only -------------------------------------
FROM ${NODE_IMAGE} AS deps
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=true
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN corepack pnpm install --frozen-lockfile --prod

# --- build: compile TypeScript to dist/ -------------------------------------
FROM deps AS build
ARG HAIL_BUILD_COMMIT
ENV HAIL_BUILD_COMMIT=${HAIL_BUILD_COMMIT}
RUN corepack pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY scripts/write-build-commit.mjs ./scripts/write-build-commit.mjs
RUN corepack pnpm build

# --- runtime ------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime

# tini reaps children and forwards signals (agent runs spawn process trees);
# git and CA certificates are needed by workers that prepare a workspace; ps
# (procps) shows which processes an agent started and whether they work.
RUN apt-get update \
  && apt-get install --yes --no-install-recommends tini git ca-certificates procps \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json LICENSE COMMERCIAL-LICENSE.md ./
COPY migrations ./migrations
COPY prompts ./prompts

# `hail` on PATH, and a scratch directory the non-root user can write to.
# Everything under /var/lib/hail is cache and scratch: it may be an emptyDir or
# tmpfs and can vanish between jobs. All state lives in Postgres.
RUN chmod 0755 dist/cli/main.js \
  && ln -s /app/dist/cli/main.js /usr/local/bin/hail \
  && mkdir -p /var/lib/hail \
  && chown node:node /var/lib/hail

# The `node` user (uid 1000, gid 1000) is provided by the base image.
USER node

# Ingest listens here when the container runs `hail serve`.
EXPOSE 8080

# Probes HAIL_HEALTHCHECK_URL when it is set (set it on ingest containers);
# otherwise only proves that the runtime starts. Reads no local file.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "/app/dist/deploy/healthcheckMain.js"]

ENTRYPOINT ["/usr/bin/tini", "--", "hail"]
CMD ["--help"]
