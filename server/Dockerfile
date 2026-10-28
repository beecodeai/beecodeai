# syntax=docker/dockerfile:1

FROM node:24-bookworm-slim AS web-build
ARG BEECODEAI_BUILD_ID
WORKDIR /build/webapp
COPY webapp/package.json webapp/package-lock.json ./
RUN --mount=type=cache,id=beecodeai-webapp-npm,target=/root/.npm,sharing=locked npm ci
COPY webapp/tsconfig.json webapp/tsconfig.app.json webapp/tsconfig.node.json webapp/vite.config.ts webapp/index.html ./
COPY webapp/public ./public
COPY webapp/src ./src
COPY webapp/scripts/build-production.mjs ./scripts/build-production.mjs
# vite.config.ts imports the PDF.js viewer assembly（#1292）；tsc 需要 .d.mts，构建期需要归档与共享配置。
COPY webapp/scripts/assemble-pdfjs-viewer.mjs webapp/scripts/assemble-pdfjs-viewer.d.mts webapp/scripts/pdfjs-viewer-config.mjs ./scripts/
COPY webapp/vendor/pdfjs-viewer ./vendor/pdfjs-viewer
RUN npm run build:production -- --output /build/web

FROM node:24-bookworm-slim AS server-build
ARG BEECODEAI_BUILD_ID
WORKDIR /build/server
COPY server/package.json server/package-lock.json ./
RUN --mount=type=cache,id=beecodeai-server-npm,target=/root/.npm,sharing=locked npm ci --ignore-scripts
COPY server/tsconfig.json ./
COPY server/src ./src
COPY server/scripts/build-production.mjs ./scripts/build-production.mjs
RUN npm run build:production -- --output /build/server-dist \
  && npm prune --omit=dev --omit=optional \
  && npm pkg delete devDependencies

FROM node:24-bookworm-slim AS runtime
ARG BEECODEAI_BUILD_ID
ENV NODE_ENV=production \
    BEECODEAI_SERVER_ENV=prod \
    BEECODEAI_SERVER_HOST=0.0.0.0 \
    BEECODEAI_SERVER_PORT=9630 \
    BEECODEAI_BUILD_ID=${BEECODEAI_BUILD_ID}
LABEL org.opencontainers.image.revision="${BEECODEAI_BUILD_ID}"
WORKDIR /app
COPY --from=server-build /build/server/package.json ./package.json
COPY --from=server-build /build/server/node_modules ./node_modules
COPY --from=server-build /build/server-dist ./dist
COPY server/drizzle ./drizzle
COPY --from=web-build /build/web ./web
RUN test -f /app/web/index.html \
  && mkdir -p /var/lib/beecodeai-server/attachments \
  && chown -R node:node /var/lib/beecodeai-server
USER node
EXPOSE 9630
VOLUME ["/var/lib/beecodeai-server/attachments"]
HEALTHCHECK --interval=10s --timeout=4s --start-period=10s --retries=3 \
  CMD ["node", "dist/container-healthcheck.js"]
CMD ["node", "dist/index.js"]

# 公开镜像 target：把 daemon/APK/Windows setup/tea 制品打进镜像，/dl 开箱可用。
# 默认 target 仍是 server（企业包继续挂载自己的 server-artifacts）。
FROM runtime AS server-with-artifacts
COPY server-artifacts/ /app/server-artifacts/
ENV BEECODEAI_SERVER_ARTIFACTS_DIR=/app/server-artifacts

# 默认 target，放在最后；内容与改动前的最终镜像一致。
FROM runtime AS server
