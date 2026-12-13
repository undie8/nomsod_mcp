# syntax=docker/dockerfile:1
# Pinned Node 22 Bookworm Slim base verified on Synology DS920+ (kernel 4.4.302+ x86_64, Node v22.24.0).
ARG NODE_IMAGE=node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

FROM ${NODE_IMAGE} AS builder
WORKDIR /build

COPY package.json package-lock.json tsconfig.json tsconfig.build.json VERSION ./
RUN npm ci

COPY src ./src
COPY scripts/mini ./scripts/mini

RUN npm run build \
 && npm run mini:build-agent \
 && npm run mini:audit-agent \
 && npm prune --omit=dev

FROM ${NODE_IMAGE} AS runtime
WORKDIR /app

RUN groupadd --gid 10001 nomsod \
 && useradd --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin nomsod \
 && mkdir -p /data /app/scripts/mini \
 && chown -R 10001:10001 /data /app

COPY --from=builder --chown=10001:10001 /build/package.json ./package.json
COPY --from=builder --chown=10001:10001 /build/VERSION ./VERSION
COPY --from=builder --chown=10001:10001 /build/node_modules ./node_modules
COPY --from=builder --chown=10001:10001 /build/dist ./dist
COPY --from=builder --chown=10001:10001 /build/scripts/mini/kksm2-cli.mjs ./scripts/mini/kksm2-cli.mjs

ENV NODE_ENV=production \
    NOMSOD_MINI_DATA_DIR=/data \
    NOMSOD_MINI_AGENT_BUNDLE_DIR=/app/dist/mini-agent \
    NOMSOD_MINI_BIND_HOST=0.0.0.0 \
    NOMSOD_MINI_PORT=3220 \
    NODE_OPTIONS=--max-old-space-size=256 \
    MALLOC_ARENA_MAX=2 \
    UV_USE_IO_URING=0

USER 10001:10001
EXPOSE 3220

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "require('node:http').get({host:'127.0.0.1',port:3220,path:'/healthz',headers:{host:new URL(process.env.NOMSOD_MINI_PUBLIC_URL).host}},r=>process.exit(r.statusCode>=200&&r.statusCode<300?0:1)).on('error',()=>process.exit(1))"]

CMD ["node", "dist/bootstrap/mini.js"]
