#!/bin/sh
set -eu

BUILD_ID=${BUILD_ID:-}
case "$BUILD_ID" in
  [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) ;;
  *) echo "BUILD_ID must be YYYYMMDDHHMMSS-12hex" >&2; exit 2 ;;
esac

: "${TAILSCALE_IP:?TAILSCALE_IP is required}"
: "${SERVER_PUBLIC_URL:?SERVER_PUBLIC_URL is required}"
: "${SERVER_INTERNAL_URL:?SERVER_INTERNAL_URL is required}"
: "${SERVER_ENV_FILE:?SERVER_ENV_FILE is required}"
[ -f "$SERVER_ENV_FILE" ] || { echo "SERVER_ENV_FILE does not exist: $SERVER_ENV_FILE" >&2; exit 2; }
grep -q '^BEECODEAI_SERVER_DATABASE_URL=.' "$SERVER_ENV_FILE" || { echo "SERVER_ENV_FILE must define BEECODEAI_SERVER_DATABASE_URL" >&2; exit 2; }
# Meilisearch 连接不再是部署期硬要求：三个 BEECODEAI_SERVER_MEILISEARCH_* 值可以由 App
# 在运行期写入 serverConfigs；缺省时搜索降级，Server 仍会 ready。

CONTAINER_NAME=${CONTAINER_NAME:-beecodeai-server}
ATTACHMENT_VOLUME=${ATTACHMENT_VOLUME:-beecodeai-server-attachments}
ARTIFACTS_DIR=${ARTIFACTS_DIR:-/var/lib/beecodeai-server/artifacts}
HOST_PORT=${HOST_PORT:-9630}
CPU_LIMIT=${CPU_LIMIT:-1}
MEMORY_LIMIT=${MEMORY_LIMIT:-1g}
LOG_MAX_SIZE=${LOG_MAX_SIZE:-10m}
LOG_MAX_FILE=${LOG_MAX_FILE:-3}
DOCKER_NETWORK=${DOCKER_NETWORK:-shared}
HEALTH_TIMEOUT_SECONDS=${HEALTH_TIMEOUT_SECONDS:-60}
# 运行期部署代号：只影响 health.deployment / 网页 <title> / 安装命令，未设置也允许。
DEPLOYMENT=${DEPLOYMENT:-}
STOP_TIMEOUT_SECONDS=${STOP_TIMEOUT_SECONDS:-20}
IMAGE="beecodeai-server:$BUILD_ID"

docker image inspect "$IMAGE" >/dev/null
if docker container inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
  docker stop --time "$STOP_TIMEOUT_SECONDS" "$CONTAINER_NAME" >/dev/null
  docker rm "$CONTAINER_NAME" >/dev/null
fi

docker run -d \
  --name "$CONTAINER_NAME" \
  --restart unless-stopped \
  --cpus "$CPU_LIMIT" \
  --memory "$MEMORY_LIMIT" \
  --log-driver json-file \
  --log-opt "max-size=$LOG_MAX_SIZE" \
  --log-opt "max-file=$LOG_MAX_FILE" \
  --network "$DOCKER_NETWORK" \
  --publish "$TAILSCALE_IP:$HOST_PORT:9630" \
  --volume "$ATTACHMENT_VOLUME:/var/lib/beecodeai-server/attachments" \
  --volume "$ARTIFACTS_DIR:$ARTIFACTS_DIR:ro" \
  --env-file "$SERVER_ENV_FILE" \
  --env "BEECODEAI_SERVER_PUBLIC_URL=$SERVER_PUBLIC_URL" \
  --env "BEECODEAI_SERVER_INTERNAL_URL=$SERVER_INTERNAL_URL" \
  --env BEECODEAI_SERVER_ATTACHMENT_DIR=/var/lib/beecodeai-server/attachments \
  --env "BEECODEAI_SERVER_ARTIFACTS_DIR=$ARTIFACTS_DIR" \
  --env "BEECODEAI_SERVER_DEPLOYMENT=$DEPLOYMENT" \
  "$IMAGE" >/dev/null

deadline=$(( $(date +%s) + HEALTH_TIMEOUT_SECONDS ))
while [ "$(date +%s)" -lt "$deadline" ]; do
  status=$(docker inspect --format '{{.State.Health.Status}}' "$CONTAINER_NAME" 2>/dev/null || true)
  case "$status" in
    healthy)
      echo "$CONTAINER_NAME is healthy ($IMAGE)"
      exit 0
      ;;
    unhealthy)
      break
      ;;
  esac
  sleep 1
done

echo "$CONTAINER_NAME failed to become healthy ($IMAGE)" >&2
docker logs --tail 100 "$CONTAINER_NAME" >&2 || true
exit 1
