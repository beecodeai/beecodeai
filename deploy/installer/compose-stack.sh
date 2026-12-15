#!/usr/bin/env bash
# 镜像引用、compose 文件生成、起服务与就绪等待。
# prepare_compose_file 的 heredoc 内容必须顶格，函数体不缩进。

prepare_compose_file() {
SCRIPT_DIR=$(cd -- "$(dirname -- "$0")" && pwd -P)
IMAGES_DIR="$SCRIPT_DIR/images/$IMAGE_ARCH"
# 离线包内一定有 images/；包里有别的架构归档、却没有当前架构时，不要静默转在线
# （断网机器上只会报“拉取失败”）。没有其他架构归档时按普通在线安装处理，避免误判无关的 images/ 目录。
if [ -d "$SCRIPT_DIR/images" ] && [ ! -f "$IMAGES_DIR/beecodeai-server.docker" ]; then
  other_server=""
  other_server=$(ls "$SCRIPT_DIR"/images/*/beecodeai-server.docker 2>/dev/null | sed -n '1p' || true)
  if [ -n "$other_server" ]; then
    fail images.offline_missing "离线包不含当前架构（${IMAGE_ARCH}）的镜像；请换对应架构的离线包，或改用在线安装"
  fi
fi
OFFLINE=0
[ -f "$IMAGES_DIR/beecodeai-server.docker" ] && OFFLINE=1

if [ "$OFFLINE" -eq 1 ]; then
  POSTGRES_REF="$POSTGRES_IMAGE"
  MEILISEARCH_REF="$MEILISEARCH_IMAGE"
  SERVER_REF="$SERVER_IMAGE"
else
  POSTGRES_REF="$IMAGE_REGISTRY/$POSTGRES_IMAGE"
  MEILISEARCH_REF="$IMAGE_REGISTRY/$MEILISEARCH_IMAGE"
  SERVER_REF="$IMAGE_REGISTRY/$SERVER_IMAGE"
fi

# podman 的两处差异：unless-stopped 开机不会被拉起（podman-restart.service 只处理 always），
# 也不支持 memswap_limit（swap 上限自动是内存的 2 倍）。
RESTART_POLICY=unless-stopped
MEMSWAP_BLOCK='    # 与 memory 上限相等 = 禁用 swap（换出索引缓冲会让重建慢一个数量级）。
    memswap_limit: "'"$MEILI_MEM"'"'
if [ "$ENGINE" = "podman" ]; then
  RESTART_POLICY=always
  MEMSWAP_BLOCK='    # podman 不支持 memswap_limit：Meilisearch 的 swap 上限是内存的 2 倍。'
fi

# ---- compose ----------------------------------------------------------------

# 两种装法共用一份模板：只差「依赖服务 / 依赖卷与网络 / server 的 env_file 与连接变量」三块。
PG_VOL=$(printf 'beecodeai-%s_postgres-data' "$DEPLOYMENT")
MEILI_VOL=$(printf 'beecodeai-%s_meilisearch-data' "$DEPLOYMENT")
SERVER_ENV_FILE_BLOCK=""
SERVER_DB_ENV=""
SERVER_MEILI_ENV=""
SERVER_NETWORKS_BLOCK=""
# 可选访问地址：非空才写进环境，空值会覆盖 --only-server 的 config/server.env。
PUBLIC_URLS_ENV=""
[ -n "${PUBLIC_URLS:-}" ] && PUBLIC_URLS_ENV="      BEECODEAI_SERVER_PUBLIC_URLS: $PUBLIC_URLS
"
if [ "$ONLY_SERVER" -eq 1 ]; then
  SERVER_ENV_FILE_BLOCK='    env_file:
      - config/server.env
'
  if [ -n "$EXTERNAL_NETWORK" ]; then
    SERVER_NETWORKS_BLOCK='    networks:
      - external
'
  fi
else
  SERVER_DB_ENV="      BEECODEAI_SERVER_DATABASE_URL: postgresql://beecodeai:$DB_PASSWORD@beecodeai-postgres-$DEPLOYMENT:5432/beecodeai
"
  SERVER_MEILI_ENV='      BEECODEAI_SERVER_MEILISEARCH_URL: http://beecodeai-meilisearch-'"$DEPLOYMENT"':7700
      BEECODEAI_SERVER_MEILISEARCH_API_KEY: '"$MEILI_MASTER_KEY"'
      BEECODEAI_SERVER_MEILISEARCH_INDEX: tasks
      BEECODEAI_SERVER_MEILISEARCH_MEMORY_MB: '"$MEILI_MB"'
'
  SERVER_NETWORKS_BLOCK='    networks:
      - beecodeai
'
fi

{
  printf 'name: beecodeai-%s\nservices:\n' "$DEPLOYMENT"
  if [ "$ONLY_SERVER" -eq 0 ]; then
    cat <<DEPS
  postgres:
    image: $POSTGRES_REF
    container_name: beecodeai-postgres-$DEPLOYMENT
    restart: $RESTART_POLICY
    environment:
      POSTGRES_USER: beecodeai
      POSTGRES_PASSWORD: $DB_PASSWORD
      POSTGRES_DB: beecodeai
    volumes:
      # 18+ 镜像的卷挂载点是 /var/lib/postgresql（数据落在卷内 18/docker）。
      # 不设 PGDATA：卷里是旧大版本数据时，镜像会拒绝启动并提示迁移，不会静默起空库。
      - postgres-data:/var/lib/postgresql
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
    deploy:
      resources:
        limits:
          memory: "$MID_MEM"
          cpus: "$MID_CPUS"
    networks:
      - beecodeai
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U beecodeai -d beecodeai"]
      interval: 5s
      timeout: 5s
      retries: 24

  meilisearch:
    image: $MEILISEARCH_REF
    container_name: beecodeai-meilisearch-$DEPLOYMENT
    restart: $RESTART_POLICY
    environment:
      MEILI_ENV: production
      MEILI_MASTER_KEY: $MEILI_MASTER_KEY
      # 数据目录跨版本必须显式升级；已是当前版本时为空操作。
      MEILI_UPGRADE_DB: "true"
      # 每个索引线程固定预留 150 MiB；线程数由内存上限和核数共同决定。
      MEILI_MAX_INDEXING_THREADS: "$MEILI_THREADS"
$MEMSWAP_BLOCK
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
    deploy:
      resources:
        limits:
          memory: "$MEILI_MEM"
          cpus: "$MEILI_CPUS"
    volumes:
      - meilisearch-data:/meili_data
    networks:
      - beecodeai
    healthcheck:
      test: ["CMD-SHELL", "curl -fsS http://localhost:7700/health || exit 1"]
      interval: 5s
      timeout: 5s
      retries: 24

DEPS
  fi
  cat <<SERVER
  server:
    image: $SERVER_REF
    container_name: beecodeai-server-$DEPLOYMENT
    restart: $RESTART_POLICY
    # 日志保留按 prod 实测速率（约 3–4 MB/h）定：100m × 5 = 500 MB，约 105–160 小时，覆盖一天并留 4 倍余量。
    # podman 旧 conmon 只按 max-size 截断，100m 约 26–32 小时。
    logging:
      driver: json-file
      options:
        max-size: "100m"
        max-file: "5"
    deploy:
      resources:
        limits:
          memory: "$MID_MEM"
          cpus: "$MID_CPUS"
    ports:
      - "$PORT:9630"
$SERVER_ENV_FILE_BLOCK    environment:
      BEECODEAI_SERVER_PUBLIC_URL: $PUBLIC_URL
      BEECODEAI_SERVER_INTERNAL_URL: $PUBLIC_URL
$PUBLIC_URLS_ENV      BEECODEAI_SERVER_ATTACHMENT_DIR: /var/lib/beecodeai-server/attachments
      BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR: /var/lib/beecodeai-server/artifacts-cache
      BEECODEAI_SERVER_DEPLOYMENT: $DEPLOYMENT
      BEECODEAI_SERVER_BOOTSTRAP_CODE: $BOOTSTRAP_CODE
      BEECODEAI_SERVER_ID: $BEECODEAI_SERVER_ID
$SERVER_DB_ENV      BEECODEAI_SERVER_SECRET_KEY: $SECRET_KEY
$SERVER_MEILI_ENV    volumes:
      - attachments:/var/lib/beecodeai-server/attachments
      - artifacts-cache:/var/lib/beecodeai-server/artifacts-cache
$SERVER_NETWORKS_BLOCK
SERVER
  printf 'volumes:\n'
  if [ "$ONLY_SERVER" -eq 0 ]; then
    cat <<DEPLOYVOL
  postgres-data:
    name: $PG_VOL
  meilisearch-data:
    name: $MEILI_VOL
DEPLOYVOL
  fi
  cat <<ATTACH
  attachments:
    name: beecodeai-$DEPLOYMENT-server-attachments
  artifacts-cache:
    name: beecodeai-$DEPLOYMENT-server-artifacts-cache

ATTACH
  if [ "$ONLY_SERVER" -eq 0 ]; then
    cat <<DEPLOYNET
networks:
  beecodeai:
    name: beecodeai-$DEPLOYMENT
DEPLOYNET
  elif [ -n "$EXTERNAL_NETWORK" ]; then
    cat <<EXTERNALNET
networks:
  external:
    external: true
    name: $EXTERNAL_NETWORK
EXTERNALNET
  fi
} >"$COMPOSE_FILE"
chmod 600 "$COMPOSE_FILE"
}

ensure_image() {
  local image="$1" archive_glob="$2" label="$3" archive out
  if docker_ image inspect "$image" >/dev/null 2>&1; then
    return 0
  fi
  if [ "$OFFLINE" -eq 1 ]; then
    log "导入 ${label} 镜像…"
    archive=$(ls "$IMAGES_DIR"/$archive_glob 2>/dev/null | sed -n '1p')
    [ -n "$archive" ] || fail images.offline_missing "离线包缺少 $label 的镜像归档（$IMAGES_DIR/${archive_glob}）"
    if ! out=$(docker_ load -i "$archive" 2>&1); then
      RAW_ERROR=$(printf '%s\n' "$out" | trim_raw)
      if [ -n "$RAW_ERROR" ]; then printf '%s\n' "$RAW_ERROR" >&2; fi
      fail images.import_failed "导入 $label 镜像失败：$archive"
    fi
    docker_ image inspect "$image" >/dev/null 2>&1 || fail images.import_unusable "$label 镜像导入后仍不可用"
  else
    log "拉取 ${label} 镜像…"
    if ! out=$(docker_ pull "$image" 2>&1); then
      RAW_ERROR=$(printf '%s\n' "$out" | trim_raw)
      if [ -n "$RAW_ERROR" ]; then printf '%s\n' "$RAW_ERROR" >&2; fi
      fail images.pull_failed "拉取 $label 镜像失败（${image}）"
    fi
  fi
}

compose_up() {
  local name="beecodeai-$1-$DEPLOYMENT" out
  if [ "$(docker_ inspect --format '{{len .NetworkSettings.Networks}}' "$name" 2>/dev/null || true)" = "0" ]; then
    docker_ rm -f "$name" >/dev/null 2>&1 || true
  fi
  if ! out=$(docker_ compose -f "$COMPOSE_FILE" -p "beecodeai-$DEPLOYMENT" up -d --remove-orphans "$1" 2>&1); then
    printf '%s
' "$out" >&2
    return 1
  fi
}

# 服务端就绪探测：只看 ready（= HTTP 起来 + 数据库连上 + 机器初始化完成），不看 search。
# 搜索是可选能力：它降级不该把安装判成失败。
#
# 容器 HEALTHCHECK 只答 liveness（进程身份），不代表服务可用；所以容器 healthy 也要再问一次 health。
#
# 超时 12 秒：服务端数据库探测预算是 5 秒，再留网络与慢设备余量。
#
# 探测失败不覆盖 SERVER_HEALTH_LAST：进程挂住/退出时，超时前最后看到的状态比「没响应」有用。
# SERVER_HEALTH_PROBE_FAILED 记「最后一次探测有没有响应」，上报摘要据此区分 state 和 last_state。
SERVER_HEALTH_LAST=""
SERVER_HEALTH_PROBE_FAILED=0
server_http_ready() {
  local body
  body=$(curl_local -fsS --max-time 12 -X POST -H 'content-type: application/json' --data '{}' \
    "http://127.0.0.1:$PORT/api/server/health" 2>/dev/null) || { SERVER_HEALTH_PROBE_FAILED=1; return 1; }
  SERVER_HEALTH_LAST=$body
  SERVER_HEALTH_PROBE_FAILED=0
  case "$body" in
    *'"ready":true'*) return 0 ;;
  esac
  return 1
}

wait_ready() {
  local name="$1" timeout="${2:-240}" stage="${3:-server}" label start_elapsed=$SECONDS status waited next_progress
  case "$stage" in
    server) label="等待服务端就绪" ;;
    database) label="等待 PostgreSQL 就绪" ;;
    search) label="等待 Meilisearch 就绪" ;;
    *) label="等待依赖服务就绪" ;;
  esac
  next_progress=$((start_elapsed + 30))
  while :; do
    waited=$((SECONDS - start_elapsed))
    [ "$waited" -lt "$timeout" ] || break
    # 等待可能持续几分钟，静默会让人以为卡住；每 30 秒报一次进度。
    if [ "$SECONDS" -ge "$next_progress" ]; then
      log "${label}…（已等 ${waited} 秒，最多 ${timeout} 秒）"
      next_progress=$((next_progress + 30))
    fi
    status=$(docker_ inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$name" 2>/dev/null || printf '')
    case "$status" in
      healthy|starting|running)
        # 这三种都只是容器层面的状态：server 的 HEALTHCHECK 只查 liveness，healthy 不等于可用，
        # 必须再问 health 的 ready；依赖容器的 healthcheck 查的就是服务本身，healthy / running 放行，
        # starting 继续等（running 也覆盖没有 Health 字段的旧版 podman-compose）。
        case "$name" in
          beecodeai-server-*) server_http_ready && return 0 ;;
          *)
            if [ "$status" = "healthy" ] || [ "$status" = "running" ]; then return 0; fi
            ;;
        esac
        ;;
      "")
        # inspect 读不到（容器还没建出来或名字不对）：不能当成就绪，服务端再试 HTTP。
        case "$name" in
          beecodeai-server-*) server_http_ready && return 0 ;;
        esac
        ;;
      unhealthy|exited|dead)
        # 容器日志在 stderr（PostgreSQL 全走 stderr），不能重定向到 /dev/null。
        docker_ logs --tail 60 "$name" >&2 || true
        fail "$stage.start_failed" "$name 没有正常启动"
        ;;
    esac
    sleep 2
  done
  waited=$((SECONDS - start_elapsed))
  docker_ logs --tail 60 "$name" >&2 || true
  case "$name" in
    beecodeai-server-*)
      # 只在最终失败时打一次：ready=false 可能是数据库不可用，也可能是初始化失败。
      # 只说「没有就绪」等于把排查成本丢给用户。
      if [ -n "${SERVER_HEALTH_LAST:-}" ]; then
        printf '服务端健康状态：%s\n' "$SERVER_HEALTH_LAST" >&2
      fi
      ;;
  esac
  fail "$stage.ready_timeout" "$name 在 ${timeout} 秒内没有就绪（实际等待 ${waited} 秒）"
}

# --only-server 的外部依赖是唯一的失败源。镜像自带的 HEALTHCHECK 只校验进程身份（service / buildId），
# 它明确接受 search.state=unavailable，所以 Meili 连不上时容器照样 healthy——这里补一次显式检查。
wait_external_deps() {
  local timeout=120 elapsed=0
  while [ "$elapsed" -lt "$timeout" ]; do
    server_http_ready && return 0
    elapsed=$((elapsed + 2))
    # --only-server 的外部依赖可能一直连不上；同样每 30 秒报一次进度。
    if [ $((elapsed % 30)) -eq 0 ]; then
      log "等待服务端就绪…（已等 ${elapsed} 秒，最多 ${timeout} 秒）"
    fi
    sleep 2
  done
  docker_ logs --tail 60 "beecodeai-server-$DEPLOYMENT" >&2 || true
  return 1
}

start_stack() {
  # podman 的 restart: always 靠开机时执行 podman-restart.service；先启用（幂等，失败不致命）。
  if [ "$ENGINE" = "podman" ] && command -v systemctl >/dev/null 2>&1; then
    $SUDO systemctl enable podman-restart.service >/dev/null 2>&1 || true
  fi
  log "准备镜像…"
  if [ "$ONLY_SERVER" -eq 0 ]; then
    ensure_image "$POSTGRES_REF" "postgres-*.docker" "PostgreSQL"
    ensure_image "$MEILISEARCH_REF" "meilisearch-*.docker" "Meilisearch"
  fi
  ensure_image "$SERVER_REF" "beecodeai-server.docker" "Server"

  if [ "$ONLY_SERVER" -eq 0 ]; then
    log "启动 PostgreSQL…"
    compose_up postgres || fail database.start_failed "启动 PostgreSQL 失败"
    wait_ready "beecodeai-postgres-$DEPLOYMENT" 180 database
    log "PostgreSQL 就绪"

    log "启动 Meilisearch…"
    compose_up meilisearch || fail search.start_failed "启动 Meilisearch 失败"
    wait_ready "beecodeai-meilisearch-$DEPLOYMENT" 180 search
    log "Meilisearch 就绪"
  fi

  log "启动 BeeCodeAI Server…"
  compose_up server || fail server.start_failed "启动 Server 失败"
  wait_ready "beecodeai-server-$DEPLOYMENT" 300 server
  log "BeeCodeAI Server 就绪"
  if [ "$ONLY_SERVER" -eq 1 ]; then
    wait_external_deps || fail server.external_deps_timeout "服务端 120 秒内没有就绪（数据库或搜索连不上）"
    log "外部 PostgreSQL / Meilisearch 连接正常"
  fi
}