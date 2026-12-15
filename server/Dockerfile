# check=skip=InvalidDefaultArgInFrom
#
# 不用 # syntax=docker/dockerfile:1：BuildKit 会从 Docker Hub 解析 frontend，夜间 CI 网络不通会直接失败。
# 本文件只用经典指令，check 指令由内置 frontend 解析，不需要外部 frontend。
#
# 镜像只做装配：web 前端、server bundle 与 /dl 制品都由 deploy/build-all.mjs 在宿主构建好，这里只 COPY。
# 镜像内没有任何编译步骤，所以两个架构的耗时几乎相同——之前 arm64 慢，是因为 web 构建与 bun 打包
# 在 QEMU 模拟下重跑（实测 453s；改为装配后 58s，amd64 60s）。
#
# 产物路径只有一套：webapp/dist（webapp 的一次构建产物）与 build/server-dist（server bundle）。

# Bun 版本唯一来源是仓库根 .mise.toml；deploy/build-products.mjs 与 publish-images.mjs 传 --build-arg。
ARG BUN_VERSION
FROM oven/bun:${BUN_VERSION}-slim AS runtime
ARG BEECODEAI_BUILD_ID
ENV NODE_ENV=production \
    BEECODEAI_SERVER_ENV=prod \
    BEECODEAI_SERVER_HOST=0.0.0.0 \
    BEECODEAI_SERVER_PORT=9630 \
    BEECODEAI_SERVER_ATTACHMENT_DIR=/var/lib/beecodeai-server/attachments \
    BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR=/var/lib/beecodeai-server/artifacts-cache \
    BEECODEAI_BUILD_ID=${BEECODEAI_BUILD_ID}
LABEL org.opencontainers.image.revision="${BEECODEAI_BUILD_ID}"
WORKDIR /app
# 直接带属主 COPY，避免先 COPY 再递归 chown 多出一整层重复内容。
COPY --chown=bun:bun build/server-dist ./dist
COPY --chown=bun:bun webapp/dist ./web
COPY --chown=bun:bun server/package.json ./package.json
COPY --chown=bun:bun server/drizzle ./drizzle
# 两个挂载点都要显式 chown：只改父目录时子目录仍是 root:755，bun 在空卷上写不进去。
RUN test -f /app/web/index.html \
  && mkdir -p /var/lib/beecodeai-server/attachments /var/lib/beecodeai-server/artifacts-cache \
  && chown bun:bun /var/lib/beecodeai-server \
    /var/lib/beecodeai-server/attachments \
    /var/lib/beecodeai-server/artifacts-cache
USER bun
EXPOSE 9630
VOLUME ["/var/lib/beecodeai-server/attachments", "/var/lib/beecodeai-server/artifacts-cache"]
HEALTHCHECK --interval=10s --timeout=4s --start-period=10s --retries=3 \
  CMD ["bun", "dist/bin/container-healthcheck.js"]
CMD ["bun", "--no-env-file", "dist/bin/index.js"]

# 带 /dl 制品的镜像 target：离线/在线部署都只交付这个镜像。
# 只装本地能直接发的制品；setup/nupkg/主机版 APK 由服务端按需从 CDN 取。
FROM runtime AS server-with-artifacts
COPY --chown=bun:bun build/server-artifacts-image/ /app/server-artifacts/
ENV BEECODEAI_SERVER_ARTIFACTS_DIR=/app/server-artifacts

# 默认 target，放在最后。
FROM runtime AS server
