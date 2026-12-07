#!/usr/bin/env bash
# BeeCodeAI 一键安装器：起服务端 + PostgreSQL + Meilisearch，并在本机装好接入器，打印访问地址和登录码。
# --only-server 只起服务端：PostgreSQL / Meilisearch 用 config/server.env 里配置的现有服务，不装本机接入器。
#
# 用法：
#   curl -fsSL https://code.ezboti.com/install.sh -o /tmp/beecodeai-install.sh
#   bash /tmp/beecodeai-install.sh [--deployment <代号>] [--port <端口>] [--public-url <URL>] [--no-daemon] [--only-server]
#
# 说明：不需要 root，也支持直接以 root 运行；非 root 时「装 Docker」「Docker 权限不足」「安装本机接入器」走 sudo。
# 验收口径：本脚本的验收只验当前代码库（真实脚本 + 本机替身/资源），不连正式站点、不依赖云端部署；上报接口不可用时安装照常成功。

# 管道守卫（POSIX 兼容，必须在 set -euo pipefail 之前）：
# 从管道读入时 $0 不是文件，直接给出正确用法，不让 shell 报 Illegal option。
if [ ! -f "$0" ]; then
  printf '请先落盘再执行：\n  curl -fsSL https://code.ezboti.com/install.sh -o /tmp/beecodeai-install.sh && bash /tmp/beecodeai-install.sh\n' >&2
  exit 1
fi
if [ -z "${BASH_VERSION:-}" ]; then
  printf '请用 bash 运行：bash %s\n' "$0" >&2
  exit 1
fi

set -euo pipefail

# __INCLUDE_JSON_LIB__
# __INCLUDE_REPORT__
# __INCLUDE_INSTALL_DOCKER__
# __INCLUDE_COMPOSE_STACK__
# __INCLUDE_DAEMON_INSTALL__

# 构建时替换的常量（不要手工改）。
BUILD_ID="__BUILD_ID__"
IMAGE_REGISTRY="__IMAGE_REGISTRY__"
POSTGRES_IMAGE="__POSTGRES_IMAGE__"
MEILISEARCH_IMAGE="__MEILISEARCH_IMAGE__"
SERVER_IMAGE="beecodeai-server:${BUILD_ID}"
INSTALL_API_ORIGIN="__INSTALL_API_ORIGIN__"
SITE_URL="https://code.ezboti.com"

usage() {
  cat <<USAGE
一键安装 BeeCodeAI（服务端 + PostgreSQL + Meilisearch + 本机接入器）。

用法：
  bash install-quick.sh [参数]
  bash install-quick.sh --only-server    只起服务端，PostgreSQL 与 Meilisearch 用现有服务

参数：
  --deployment <代号>   部署代号，默认 prod；目录 ~/deploy/beecodeai-<代号>/
                        本机只有一个已有部署时，省略会沿用它；有多个部署时必须写明
  --port <端口>         服务端端口；不指定时新装自动选空闲端口（从 9630 起），
                        重跑沿用配置；显式指定时严格使用
  --public-url <URL>    对外访问地址；显式指定时不自动选端口，固定 9630
                        （除非同时给 --port）
  --no-daemon           不安装也不升级本机接入器；PostgreSQL / Meilisearch / 服务端照常
  --only-server         不启动 PostgreSQL / Meilisearch，连接 config/server.env 里配置的现有服务；
                        也不安装本机接入器（隐含 --no-daemon）。外部数据库模式；重跑要继续用它，
                        必须照样带这个参数。
  --install-docker      运维/排障用：只安装 Docker 并退出，不进入产品的一键安装流程
                        （不写部署配置、不装服务、不上报；macOS、podman 壳环境不适用）
  --run-as <用户名>      以 root 运行时：先判断该用户能不能用 Docker；能用就跳过去，不能用才
                        装/启动 Docker、补 Compose、能授权就加 docker 组，然后交棒给该用户继续安装。
                        显式传入时优先于「sudo 进来自动降权」；桌面端在 WSL 里使用。
  -h, --help            显示本帮助

退出码：
  0  服务端已就绪（默认装法还要求接入器已装好；--no-daemon、--only-server，或已认领但本机从没装过接入器时也是 0）
  1  安装失败，服务端没有就绪或访问不到
  2  服务端已就绪、可以登录使用，但本机接入器该装却没装好（按提示重跑即可补装）

说明：
  不需要 root；只有装 Docker、安装本机接入器（systemd / launchd 服务）、或 Docker 权限不足时会用到 sudo。
  以 root 直接运行也支持（服务与接入器会以 root 身份运行）；非 root 时提权走 sudo。
  带参数重跑 = 升级/重配置；不带参数重跑沿用 config/deploy.env 里的端口、地址与密钥。
  省略 --deployment 时按本机唯一部署继续；有多个部署会直接失败，不会默认 prod。
  安装模式由本次是否带 --only-server 决定；外部数据库部署重跑时必须照样带 --only-server，
  不带参数会切回默认装法（内置数据库）。切换会改变数据源，安装器会打印提示。
  已装过接入器时重跑 = 重装/升级接入器（不改配置，重新拉起服务）。
  切换模式时会把上一次由本安装器创建的 PostgreSQL / Meilisearch 容器移除
  （命名数据卷保留；切回默认装法会复用原卷）。
  --only-server 装完会等 /api/server/health 就绪再打印结果；数据库或搜索连不上时直接失败。
USAGE
}

# ---- 上报与失败处理 ---------------------------------------------------------
# 上报目标是构建期注入的常量：正式包是站点地址，非 prod 构建是空（不上报）。
FAIL_EXIT_CODE=1
REPORTED=0
SUCCESS=0
STARTED=0
# 部署段（--run-as 的 root 段 exec 过来的）由 root 段把 ID 传进来：一开始就采用，
# 这样部署段的早期失败也能发出 end。是否部署段由下面的参数预检决定。
BEECODEAI_SERVER_ID="${BEECODEAI_SERVER_ID:-}"
PREVIOUS_BUILD_ID=""
PLATFORM="linux"
OS_VALUE=""
ENGINE="none"
ENGINE_BIN=docker
DOCKER_SHELL=0
ENGINE_VERSION=""
COMPOSE_VERSION=""
ENGINE_USABLE=false
DISK_FREE_GB=""
PUBLIC_URL_SOURCE=""
LAST_CODE=""
LAST_ERROR=""
RAW_ERROR=""

log() { printf '%s\n' "$*"; }
warn() { printf '提示：%s\n' "$*" >&2; }


on_exit() {
  local rc=$?
  if command -v cleanup_temp_sources >/dev/null 2>&1; then cleanup_temp_sources || true; fi
  [ "${REPORTED:-0}" -eq 1 ] && return 0
  [ "${SUCCESS:-0}" -eq 1 ] && return 0
  case "$rc" in
    0) return 0 ;;
    129|130|143) report_failure internal.interrupted "用户中断（信号 ${rc}）" ;;
    *) report_failure internal.crashed "安装脚本异常退出（码 ${rc}）" ;;
  esac
  return 0
}

# 原始参数：sudo 重入时要原样带过去（下面解析会把 $@ 消费掉）。
ORIG_ARGS=("$@")

# 部署段：root 段已经发过 start，这里只负责收口。必须在解析其余参数之前识别，
# 这样部署段的参数/配置校验失败也能发出一条 end；单独传这个参数会被拒绝，
# 避免发出没有 start 的 end。
DEPLOY_STAGE=0
for _arg in "$@"; do
  case "$_arg" in --deploy-stage) DEPLOY_STAGE=1 ;; esac
done
if [ "$DEPLOY_STAGE" -eq 1 ]; then
  _stage_prev=""
  _stage_user=""
  for _arg in "$@"; do
    [ "$_stage_prev" = "--run-as" ] && _stage_user="$_arg"
    _stage_prev="$_arg"
  done
  [ -n "$_stage_user" ] || fail config.invalid_flag "--deploy-stage 是内部参数，不能单独使用"
  [ "$(id -un)" = "$_stage_user" ] || fail config.invalid_flag "--deploy-stage 只能由 --run-as 的交接进入"
  STARTED=1
fi

DEPLOYMENT_ARG=""
PORT_ARG=""
PUBLIC_URL_ARG=""
RUN_AS_ARG=""
INSTALL_DOCKER_ONLY=0
INSTALL_DAEMON=1
ONLY_SERVER=0

while [ $# -gt 0 ]; do
  case "$1" in
    --deployment) DEPLOYMENT_ARG=${2:-}; [ -n "$DEPLOYMENT_ARG" ] || fail config.invalid_flag "--deployment 需要一个值"; shift 2 ;;
    --port) PORT_ARG=${2:-}; [ -n "$PORT_ARG" ] || fail config.invalid_flag "--port 需要一个值"; shift 2 ;;
    --public-url) PUBLIC_URL_ARG=${2:-}; [ -n "$PUBLIC_URL_ARG" ] || fail config.invalid_flag "--public-url 需要一个值"; shift 2 ;;
    --no-daemon) INSTALL_DAEMON=0; shift ;;
    --only-server) ONLY_SERVER=1; INSTALL_DAEMON=0; shift ;;
    --install-docker) INSTALL_DOCKER_ONLY=1; shift ;;
    --run-as) RUN_AS_ARG=${2:-}; [ -n "$RUN_AS_ARG" ] || fail config.invalid_flag "--run-as 需要一个用户名"; shift 2 ;;
    --deploy-stage) shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; fail config.invalid_flag "未知参数：$1" ;;
  esac
done

if [ -n "$RUN_AS_ARG" ] && [ "$INSTALL_DOCKER_ONLY" -eq 1 ]; then
  fail config.invalid_flag "--run-as 不能与 --install-docker 一起用"
fi

# ---- 基本环境 ---------------------------------------------------------------

OS=$(uname -s)
case "$OS" in
  Linux|Darwin) ;;
  *) fail system.os_unsupported "不支持的系统：${OS}（只支持 Linux 与 macOS）" ;;
esac

if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_USER:-}" ] && [ "${SUDO_USER}" != "root" ] && [ -z "$RUN_AS_ARG" ]; then
  # 习惯性 sudo 进来的，切回真实用户跑，避免部署目录落在 /root。
  # 显式带 --run-as 时不提前降权：要先用 root 判断/准备 Docker，再切到目标用户。
  exec sudo -u "$SUDO_USER" -H bash "$0" "${ORIG_ARGS[@]+"${ORIG_ARGS[@]}"}"
fi
# root 时所有提权命令直接执行；非 root 时统一前缀 ${SUDO}。
if [ "$(id -u)" -eq 0 ]; then SUDO=""; else SUDO="sudo"; fi

ARCH=$(uname -m)
case "$ARCH" in
  x86_64|amd64) IMAGE_ARCH=amd64 ;;
  aarch64|arm64) IMAGE_ARCH=arm64 ;;
  *) fail system.arch_unsupported "不支持的 CPU 架构：$ARCH" ;;
esac

# 有些环境（ssh 非登录 shell、cron、GUI 启动）的 PATH 里没有 /usr/local/bin，
# docker 装了也找不到；按常见安装位置补一次，不覆盖用户已有的。
ensure_docker_in_path() {
  command -v docker >/dev/null 2>&1 && return 0
  local cand
  for cand in \
    /usr/local/bin/docker \
    /opt/homebrew/bin/docker \
    "$HOME/.orbstack/bin/docker" \
    "/Applications/Docker.app/Contents/Resources/bin/docker"; do
    if [ -x "$cand" ]; then
      PATH="$(dirname -- "$cand"):$PATH"
      export PATH
      return 0
    fi
  done
  return 1
}
ensure_docker_in_path || true

DOCKER_SUDO=0

# 所有容器引擎调用都走这里：ENGINE_BIN 是 docker 或 podman 壳对应的 podman，
# 需要 root 时自动加 sudo（podman 固定 rootful，见 detect_engine 的说明）。
docker_() {
  if [ "$DOCKER_SUDO" -eq 1 ]; then
    command $SUDO "$ENGINE_BIN" "$@"
  else
    command "$ENGINE_BIN" "$@"
  fi
}

docker_bin_ok() { command -v "$ENGINE_BIN" >/dev/null 2>&1; }

docker_user_ok() {
  docker_bin_ok || return 1
  command "$ENGINE_BIN" info >/dev/null 2>&1 || return 1
  command "$ENGINE_BIN" compose version >/dev/null 2>&1 || return 1
}

docker_compose_ok() {
  command "$ENGINE_BIN" compose version >/dev/null 2>&1
}

# 能否用 sudo 跑引擎。sudo 要密码时，只有交互终端才去问（非终端环境不挂住）。
sudo_docker_ok() {
  docker_bin_ok || return 1
  if [ -z "$SUDO" ]; then command "$ENGINE_BIN" info >/dev/null 2>&1 && command "$ENGINE_BIN" compose version >/dev/null 2>&1; return $?; fi
  command -v sudo >/dev/null 2>&1 || return 1
  if command $SUDO -n "$ENGINE_BIN" info >/dev/null 2>&1; then
    command $SUDO -n "$ENGINE_BIN" compose version >/dev/null 2>&1
    return $?
  fi
  [ -t 0 ] || return 1
  command $SUDO "$ENGINE_BIN" info >/dev/null 2>&1 || return 1
  command $SUDO "$ENGINE_BIN" compose version >/dev/null 2>&1
}

# 提权后的说法：podman 是 rootful 运行，docker 是组权限。
warn_engine_sudo() {
  if [ "$ENGINE" = "podman" ]; then
    warn "本次用 sudo 运行 podman（rootful）：容器会在开机时由 podman-restart.service 拉起"
  else
    warn "当前用户没有 Docker 权限，本次用 sudo 运行 Docker；以后想免 sudo，执行 sudo usermod -aG docker $(id -un) 后重新登录"
  fi
}

# 引擎探测：docker 命令由 podman 提供（podman-docker 壳）或只有 podman 时按 podman 走。
# podman 之后固定用 rootful（非 root 用 sudo）：rootless 是另一套存储、默认没有 linger，
# 退出登录/重启后容器不会回来，和 Docker 的守护进程模型不等价。
detect_engine() {
  local v
  ENGINE=none
  ENGINE_BIN=docker
  ENGINE_VERSION=""
  COMPOSE_VERSION=""
  ENGINE_USABLE=false
  if command -v docker >/dev/null 2>&1; then
    v=$(docker --version 2>/dev/null || true)
    case "$v" in
      # podman 的 docker 兼容壳：不能直接再装 docker-ce（两个包都提供 /usr/bin/docker）。
      *podman*) DOCKER_SHELL=1; ENGINE=podman; ENGINE_BIN=podman ;;
      *)
        ENGINE=docker
        ENGINE_VERSION=$(printf '%s' "$v" | sed -n 's/.*[Vv]ersion[v ]*\([0-9][0-9.]*\).*/\1/p') || true
        ;;
    esac
  elif command -v podman >/dev/null 2>&1 && podman compose version >/dev/null 2>&1; then
    # 只有 provider 可用才算「能承载」；只有 podman 二进制时按没装引擎处理，后续装 Docker。
    ENGINE=podman
    ENGINE_BIN=podman
  fi
  if [ "$ENGINE" = "podman" ]; then
    ENGINE_VERSION=$(podman --version 2>/dev/null | sed -n 's/.*version \([0-9][0-9.]*\).*/\1/p') || true
    COMPOSE_VERSION=$(podman-compose --version 2>/dev/null | sed -n 's/.*version[: ]*\([0-9][0-9.]*\).*/\1/p' | sed -n '1p') || true
    if podman info >/dev/null 2>&1; then
      ENGINE_USABLE=true
    elif [ -n "$SUDO" ] && command $SUDO -n podman info >/dev/null 2>&1; then
      ENGINE_USABLE=true
    fi
    return 0
  fi
  if [ "$ENGINE" = "docker" ]; then
    COMPOSE_VERSION=$(docker compose version 2>/dev/null | sed -n 's/.*version v*\([0-9][0-9.]*\).*/\1/p') || true
    if docker info >/dev/null 2>&1; then
      ENGINE_USABLE=true
    elif [ -n "$SUDO" ] && command "$SUDO" -n docker info >/dev/null 2>&1; then
      ENGINE_USABLE=true
    fi
  fi
}
detect_engine

# ---- 退出收口：临时源清理、失败上报、联系行各只做一次 ---------------------

trap on_exit EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# 运维/排障开关：只把 Docker 装好就退出，不进入产品的一键安装流程
# （不写部署配置、不装服务、不发安装上报）。不要把它和完整安装的上报起点绑在一起；
# 用户的一键安装走的是下面的 --run-as / 正常安装路径。
if [ "$INSTALL_DOCKER_ONLY" -eq 1 ]; then
  if docker_user_ok; then
    if [ "$ENGINE" = "podman" ]; then log "已可用的容器引擎是 podman，不需要安装 Docker。"; else log "Docker 已经可用，不需要安装。"; fi
    exit 0
  fi
  install_docker
  log "Docker 已就绪。"
  exit 0
fi

# ---- --run-as：root 先判断/准备 Docker，再切到目标用户 ---------------------
# 显式传入时优先于上面的 SUDO_USER 自动降权：先用 root 判断/准备 Docker，再切用户。
# 不依赖 Docker Desktop：用户已有的 Docker 能用就什么都不改，不能用才由 root 准备。

# 环境是否由 systemd 托管（WSL 没开 systemd 时 PID 1 是 init）。
systemd_managed() {
  [ "$(ps -p 1 -o comm= 2>/dev/null | tr -d '[:space:]')" = "systemd" ]
}

# 环境不支持托管 Docker：说明原因并停止本次操作（不装包、不启服务、不改配置）。
# 退出码 4 是给客户端的界面信号（区别于普通失败的 1）。
env_unsupported() { # $1=错误码 $2=文案
  printf '安装失败：%s\n' "$2" >&2
  report_failure "$1" "$2"
  exit 4
}

user_docker_ready() { # $1=用户名；以该用户身份探测 Docker
  sudo -u "$1" -H bash -lc 'docker info >/dev/null 2>&1 && docker compose version >/dev/null 2>&1'
}

prepare_docker_for_user() { # $1=用户名；只以 root 做必要的事
  local user="$1"
  if docker_user_ok; then
    log "Docker 已经可用。"
  elif [ "$ENGINE" = "podman" ] || [ "$DOCKER_SHELL" -eq 1 ]; then
    install_docker
  elif docker_bin_ok; then
    if command "$ENGINE_BIN" info >/dev/null 2>&1; then
      # Docker 已经在跑：只可能缺 Compose 插件，补插件即可，不需要系统托管。
      log "Docker 已经在运行。"
    else
      # Docker 装了但连不上：需要「启动 Docker 服务」，这一步才依赖 systemd。
      if ! systemd_managed; then
        env_unsupported docker.not_running "这台电脑的 WSL 不能自动安装或启动 Docker，无法继续安装或启动服务。请改用标准 Ubuntu 的 WSL2 环境后重试；需要帮助可以查看安装指引。"
      fi
      start_docker_service || true
      if ! command "$ENGINE_BIN" info >/dev/null 2>&1; then
        fail docker.not_running "有 Docker 命令但连不上：先启动 Docker，再重试"
      fi
    fi
    if ! docker_compose_ok; then
      ensure_compose_plugin || fail docker.compose_missing "Docker 在运行，但缺 Compose v2 插件，自动补装失败。请先装好 docker-compose-plugin 后重跑"
    fi
  else
    # 需要装 Docker：没有 systemd 托管时装上也起不来，停在装包之前。
    if ! systemd_managed; then
      env_unsupported docker.autoinstall_unsupported "这台电脑的 WSL 不能自动安装或启动 Docker，无法继续安装或启动服务。请改用标准 Ubuntu 的 WSL2 环境后重试；需要帮助可以查看安装指引。"
    fi
    install_docker
    log "Docker 已就绪。"
  fi
  if [ "$ENGINE" = "docker" ] && [ "$DOCKER_SHELL" -eq 0 ] && getent group docker >/dev/null 2>&1; then
    usermod -aG docker "$user" || fail docker.install_failed "把 ${user} 加入 docker 组失败"
    log "已把 Docker 权限授予 ${user}。"
  fi
}

env_get() {
  local file="$1" want="$2" line value=""
  [ -f "$file" ] || { printf ""; return 0; }
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}
    case "$line" in
      "$want"=*) value=${line#*=} ;;
    esac
  done <"$file"
  printf '%s' "$value"
}

os_value() {
  if [ "$OS" = "Darwin" ]; then
    printf 'macos-%s' "$(sw_vers -productVersion 2>/dev/null || printf unknown)"
    return 0
  fi
  local id="" ver=""
  if [ -r /etc/os-release ]; then
    id=$(. /etc/os-release; printf '%s' "${ID:-}")
    ver=$(. /etc/os-release; printf '%s' "${VERSION_ID:-}")
  fi
  id=$(printf '%s' "${id:-linux}" | tr 'A-Z' 'a-z')
  ver=$(printf '%s' "$ver" | tr 'A-Z' 'a-z')
  if [ -n "$ver" ]; then printf '%s-%s' "$id" "$ver"; else printf '%s' "$id"; fi
}

disk_free_gb() {
  local path="$DEPLOY_ROOT" free fmt
  if [ "$ENGINE_USABLE" = "true" ]; then
    case "$ENGINE" in
      docker) fmt='{{.DockerRootDir}}' ;;
      podman) fmt='{{.Store.GraphRoot}}' ;;
      *) fmt='' ;;
    esac
    if [ -n "$fmt" ]; then
      # 与 detect_engine 同一套提权：当前用户没有引擎权限、sudo 免密时，普通 info 取不到。
      path=$(docker_ info --format "$fmt" 2>/dev/null || true)
      if [ -z "$path" ] && [ -n "$SUDO" ]; then
        path=$(command "$SUDO" -n "$ENGINE_BIN" info --format "$fmt" 2>/dev/null || true)
      fi
      [ -n "$path" ] || path="$DEPLOY_ROOT"
    fi
  elif [ -d /var/lib/docker ]; then
    path=/var/lib/docker
  fi
  [ -d "$path" ] || path="$DEPLOY_ROOT"
  free=$(df -Pk "$path" 2>/dev/null | awk 'NR==2{print $4}')
  case "$free" in
    ''|*[!0-9]*)
      # Docker 数据目录一般是 root 独占（drwx--x---）：普通用户 df 不到，有免密 sudo 时再量一次；
      # 没有就如实返回 null，不拿别的文件系统冒充 Docker 盘。
      if [ -n "$SUDO" ]; then
        free=$(command "$SUDO" -n df -Pk "$path" 2>/dev/null | awk 'NR==2{print $4}')
      fi
      ;;
  esac
  case "$free" in ''|*[!0-9]*) return 1 ;; esac
  printf '%s' $((free / 1024 / 1024))
}

random_hex() { od -An -N "$1" -tx1 /dev/urandom | tr -d ' \n'; }

# 部署代号校验：只允许小写字母、数字、连字符，首字符须字母或数字，最多 31 个字符。
# 早流程（--run-as 写 ID 之前）和主流程共用这一个函数，避免两处规则漂移。
validate_deployment_code() { # $1=代号
  case "$1" in
    ""|*[!a-z0-9-]*) fail config.invalid_name "非法的部署代号：$1（只能用小写字母、数字、连字符）" ;;
    [a-z0-9]*) ;;
    *) fail config.invalid_name "非法的部署代号：$1（要以小写字母或数字开头）" ;;
  esac
  [ "${#1}" -le 31 ] || fail config.invalid_name "部署代号太长：$1（最多 31 个字符）"
}

# 以 root 完成「写 ID → 发 start → 准备 Docker」，然后 exec 交给目标用户继续安装。
# exec 之后没有父进程：不会再重复上报，也不需要跨进程标记或退出码传递。
early_run_as_install() { # $1=目标用户
  local user="$1" code="$DEPLOYMENT_ARG" home
  # 部署代号用与主流程同一个校验函数，早点失败，不留下配置文件、不准备 Docker。
  validate_deployment_code "$code"
  # 用 getent 取真实家目录（不在 /home 下的用户也能装）；取不到才退回 /home/<user>。
  home=$(getent passwd "$user" 2>/dev/null | cut -d: -f6)
  [ -n "$home" ] || home="/home/$user"
  local cfg_dir="$home/deploy/beecodeai-$code/config"
  local cfg="$cfg_dir/deploy.env"

  # 1) 先以目标用户身份写服务 ID（只写 ID，不写成功标记、不写端口/密钥/地址）。
  #    目录 0700、文件 0600，和安装器自己写配置时一致。
  if ! sudo -u "$user" -H test -d "$cfg_dir" 2>/dev/null; then
    sudo -u "$user" -H mkdir -p "$cfg_dir" || fail config.dir_unreadable "创建部署配置目录失败：$cfg_dir"
  fi
  sudo -u "$user" -H chmod 700 "$cfg_dir" 2>/dev/null || true
  # 用目标用户的权限判断可读性（root 永远可读，不能拿 root 的判断当依据）。
  if sudo -u "$user" -H test -f "$cfg" 2>/dev/null && ! sudo -u "$user" -H test -r "$cfg" 2>/dev/null; then
    fail config.dir_unreadable "部署配置不可读：先执行 sudo chown -R $user: $cfg_dir 再重跑"
  fi
  # 已有配置里的部署代号必须和这次一致，否则读到的会是另一个部署的身份。
  local old_code
  old_code=$(env_get "$cfg" DEPLOYMENT)
  if [ -n "$old_code" ] && [ "$old_code" != "$code" ]; then
    fail config.deployment_mismatch "配置属于另一个部署代号（${old_code}），请换一个 --deployment"
  fi
  if ! sudo -u "$user" -H grep -q '^BEECODEAI_SERVER_ID=' "$cfg" 2>/dev/null; then
    local new_id
    new_id=$(random_hex 16)
    printf 'BEECODEAI_SERVER_ID=%s\n' "$new_id" |
      sudo -u "$user" -H tee -a "$cfg" >/dev/null || fail config.dir_unreadable "写入服务 ID 失败：$cfg"
    sudo -u "$user" -H chmod 600 "$cfg" 2>/dev/null || true
  fi
  BEECODEAI_SERVER_ID=$(env_get "$cfg" BEECODEAI_SERVER_ID)

  # 2) 在这里（第一个装包/启服务/改权限动作之前）发 start，一次安装只发这一条。
  #    start 里要带准的平台信息：这些探测都是只读的，先算好再发。
  case "$OS" in
    Darwin) PLATFORM=macos ;;
    *) PLATFORM=linux ;;
  esac
  if [ "$OS" = "Linux" ] && grep -qi microsoft /proc/version 2>/dev/null; then
    PLATFORM=wsl
  fi
  OS_VALUE=$(os_value)
  # disk_free_gb 依赖这两个变量；父进程阶段它们还没被赋值，先给安全默认。
  : "${DEPLOY_ROOT:=}"
  : "${ENGINE_USABLE:=false}"
  DISK_FREE_GB=$(disk_free_gb 2>/dev/null || true)
  PREVIOUS_BUILD_ID=$(env_get "$cfg" INSTALLED_BUILD_ID)
  STARTED=0
  report_start

  # 3) 准备 Docker：需要装/启而环境不支持时，这里会以退出码 4 停（不装包、不启服务）。
  if user_docker_ready "$user"; then
    log "当前用户已经可以直接使用 Docker，跳过准备。"
  else
    prepare_docker_for_user "$user"
  fi

  # 4) 交棒：exec 到目标用户继续安装。成功后本进程已被替换，没有父进程；
  #    失败（sudo 不可用、脚本读不到）按约定不补发 end，客户端按实际非零退出报失败。
  REPORTED=1
  exec sudo -u "$user" -H env BEECODEAI_SERVER_ID="$BEECODEAI_SERVER_ID" \
    bash "$0" "${ORIG_ARGS[@]+"${ORIG_ARGS[@]}"}" --deploy-stage
}

if [ -n "$RUN_AS_ARG" ]; then
  case "$OS" in
    Linux) ;;
    *) fail config.invalid_flag "--run-as 只在 Linux（WSL）上使用" ;;
  esac
  # 用户名只做最小校验：非空、不以 - 开头（避免被 sudo/id 当成选项）。
  # 是否合法交给系统判断（id -u 能查到即可）：不按字符集白名单限制，
  # 否则系统里已有的大写、带点号的账户会被误拒。
  case "$RUN_AS_ARG" in
    -*) fail config.invalid_flag "非法的用户名：${RUN_AS_ARG}（不能以 - 开头）" ;;
  esac
  id -u "$RUN_AS_ARG" >/dev/null 2>&1 || fail config.invalid_user "用户不存在：${RUN_AS_ARG}"
  if [ "$(id -u)" -eq 0 ]; then
    if [ "$RUN_AS_ARG" != "root" ]; then
      command -v sudo >/dev/null 2>&1 || fail docker.sudo_missing "切换到 ${RUN_AS_ARG} 需要 sudo，但系统里没有 sudo"
      # 早失败（用户不存在、没有 sudo）不发 start；到这里才算真正开始安装。
      [ -n "$DEPLOYMENT_ARG" ] || fail config.invalid_flag "--run-as 需要同时给 --deployment（桌面端会传）"
      early_run_as_install "$RUN_AS_ARG"
      exit $?
    fi
    # --run-as root：不切换；后续流程按 root 处理 Docker
  elif [ "$(id -un)" != "$RUN_AS_ARG" ]; then
    fail config.invalid_flag "--run-as 需要以 root 运行（或由该用户自己运行）"
  fi
fi

# root 也允许装：只提示不禁止；接入器按 root 账户解析（daemon 侧同步改）。
if [ "$(id -u)" -eq 0 ]; then
  warn "当前以 root 运行：服务与接入器都会以 root 身份运行"
fi

# ---- 部署根与配置 -----------------------------------------------------------


DEPLOYMENT=${DEPLOYMENT_ARG:-prod}

# 省略代号时按本机已有部署判断：只有一个就沿用它，多个无法判断就失败。
# 判据只认安装器自己写的 config/deploy.env；compose.yaml 是后面才生成的，不能当判据。
if [ -z "$DEPLOYMENT_ARG" ]; then
  existing_codes=""
  existing_count=0
  for existing_config in "$HOME"/deploy/beecodeai-*/config/deploy.env; do
    [ -f "$existing_config" ] || continue
    existing_dir=${existing_config%/config/deploy.env}
    existing_code=${existing_dir##*/beecodeai-}
    [ -n "$existing_code" ] || continue
    # 配置里的代号和目录名不一致：复制/改名出来的目录，不是可升级的目标。
    existing_recorded=$(env_get "$existing_config" DEPLOYMENT)
    if [ -n "$existing_recorded" ] && [ "$existing_recorded" != "$existing_code" ]; then
      continue
    fi
    existing_count=$((existing_count + 1))
    existing_codes="${existing_codes:+${existing_codes}、}${existing_code}"
  done
  if [ "$existing_count" -eq 1 ]; then
    DEPLOYMENT=$existing_codes
  elif [ "$existing_count" -gt 1 ]; then
    fail config.deployment_required "本机有多个部署（${existing_codes}），无法判断要升级哪一个；请用 --deployment 指定部署代号。"
  fi
fi

validate_deployment_code "$DEPLOYMENT"

DEPLOY_ROOT="$HOME/deploy/beecodeai-$DEPLOYMENT"
CONFIG_DIR="$DEPLOY_ROOT/config"
CONFIG_FILE="$CONFIG_DIR/deploy.env"
COMPOSE_FILE="$DEPLOY_ROOT/compose.yaml"

env_set() {
  # 只替换/追加点名的键，其它行原样保留；不用关联数组（macOS 的 bash 3.2 没有）。
  local file="$1"; shift
  local dir tmp line key pair skip
  dir=$(dirname -- "$file")
  mkdir -p "$dir"
  tmp=$(mktemp "$dir/.deploy-env.XXXXXX")
  chmod 600 "$tmp"
  if [ -f "$file" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      line=${line%$'\r'}
      skip=0
      case "$line" in
        *=*)
          key=${line%%=*}
          for pair in "$@"; do
            if [ "${pair%%=*}" = "$key" ]; then
              printf '%s\n' "$pair" >>"$tmp"
              skip=1
              break
            fi
          done
          ;;
      esac
      [ "$skip" -eq 1 ] || printf '%s\n' "$line" >>"$tmp"
    done <"$file"
  fi
  for pair in "$@"; do
    key=${pair%%=*}
    skip=0
    if [ -f "$tmp" ]; then
      while IFS= read -r line || [ -n "$line" ]; do
        case "$line" in
          "$key"=*) skip=1; break ;;
        esac
      done <"$tmp"
    fi
    [ "$skip" -eq 1 ] || printf '%s\n' "$pair" >>"$tmp"
  done
  mv -f -- "$tmp" "$file"
  chmod 600 "$file"
}

random_code() {
  local hex code="" i ch
  hex=$(od -An -N 16 -tx1 /dev/urandom | tr -d ' \n')
  i=1
  while [ "${#code}" -lt 8 ]; do
    ch=$(printf '%s' "$hex" | cut -c"$i")
    code="$code$(printf '%s' "0123456789ABCDEF" | cut -c$((16#$ch + 1)))"
    i=$((i + 1))
  done
  printf '%s' "$code"
}

# ---- 访问地址：一路兜底，不失败 ---------------------------------------------

tailscale_bin() {
  if command -v tailscale >/dev/null 2>&1; then
    printf '%s' tailscale
  elif [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]; then
    printf '%s' /Applications/Tailscale.app/Contents/MacOS/Tailscale
  fi
}

# 云厂商的链路本地 metadata：只在真正是那家云、且能直连时才有值。
cloud_public_ipv4() {
  local url ip
  for url in \
    http://100.100.100.200/latest/meta-data/public-ipv4 \
    http://metadata.tencentyun.com/latest/meta-data/public-ipv4; do
    ip=$(curl -fsS --max-time 1 "$url" 2>/dev/null | tr -d '\r\n' || true)
    case "$ip" in
      ''|*[!0-9.]*) continue ;;
    esac
    case "$ip" in
      *.*.*.*) printf '%s' "$ip"; return 0 ;;
    esac
  done
  return 1
}

detect_public_host() {
  local host="" ts iface
  DETECTED_SOURCE=""
  ts=$(tailscale_bin)
  if [ -n "$ts" ]; then
    # tailscale 装了但没登录/没启动时 status 返回非 0；pipefail 下不能让探测把安装带崩。
    host=$("$ts" status --json 2>/dev/null | sed -n 's/.*"DNSName"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | sed -n '1p' || true)
    [ "$host" = "null" ] && host=""
    host=${host%.}
    [ -n "$host" ] && DETECTED_SOURCE=tailscale
  fi
  if [ -z "$host" ] && [ "$OS" = "Linux" ]; then
    host=$(cloud_public_ipv4 2>/dev/null || true)
    [ -n "$host" ] && DETECTED_SOURCE=cloud-metadata
  fi
  if [ -z "$host" ] && [ "$OS" = "Linux" ] && command -v ip >/dev/null 2>&1; then
    host=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i=1;i<=NF;i++) if ($i=="src") print $(i+1)}' | sed -n '1p' || true)
    [ -n "$host" ] && DETECTED_SOURCE=route
  fi
  if [ -z "$host" ] && [ "$OS" = "Darwin" ] && command -v route >/dev/null 2>&1; then
    iface=$(route -n get default 2>/dev/null | awk '/interface:/{print $2}' | sed -n '1p')
    if [ -n "$iface" ] && command -v ipconfig >/dev/null 2>&1; then
      host=$(ipconfig getifaddr "$iface" 2>/dev/null || true)
      [ -n "$host" ] && DETECTED_SOURCE=route
    fi
  fi
  if [ -z "$host" ] && command -v ip >/dev/null 2>&1; then
    host=$(ip -4 addr show scope global 2>/dev/null | awk '/inet /{print $2}' | cut -d/ -f1 | sed -n '1p' || true)
    [ -n "$host" ] && DETECTED_SOURCE=route
  fi
  if [ -z "$host" ] && command -v ifconfig >/dev/null 2>&1; then
    host=$(ifconfig 2>/dev/null | awk '/inet /{print $2}' | grep -v '^127\.' | sed -n '1p' || true)
    [ -n "$host" ] && DETECTED_SOURCE=route
  fi
  [ -n "$host" ] || DETECTED_SOURCE=localhost
  HOST="$host"
}

# ---- 身份、地址与上报（都必须早于 Docker）---------------------------------

# 部署代号不一致要在读 SERVER_ID 之前判掉：那时读到的会是另一个部署的身份。
OLD_DEPLOYMENT=$(env_get "$CONFIG_FILE" DEPLOYMENT)
if [ -n "$OLD_DEPLOYMENT" ] && [ "$OLD_DEPLOYMENT" != "$DEPLOYMENT" ]; then
  fail config.deployment_mismatch "配置属于另一个部署代号（${OLD_DEPLOYMENT}），请换一个 --deployment"
fi

# 旧组件安装器以 root 创建 config/。先给出能照做的提示，而不是让后面的重定向报「权限不够」。
if [ -d "$CONFIG_DIR" ] && { [ ! -r "$CONFIG_DIR" ] || [ ! -x "$CONFIG_DIR" ]; }; then
  fail config.dir_unreadable "配置目录不可读（旧安装器以 root 创建）：先执行 sudo chown -R $(id -un): $CONFIG_DIR 再重跑"
fi
mkdir -p "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR" 2>/dev/null || true
[ -f "$CONFIG_FILE" ] || { : >"$CONFIG_FILE"; chmod 600 "$CONFIG_FILE"; }

SERVER_ENV_FILE="$CONFIG_DIR/server.env"
EXTERNAL_NETWORK=""
if [ "$ONLY_SERVER" -eq 1 ]; then
  command -v curl >/dev/null 2>&1 || fail config.only_server_incomplete "--only-server 需要 curl（用于就绪检查），装好后重跑"
  [ -f "$SERVER_ENV_FILE" ] ||
    fail config.only_server_incomplete "--only-server 需要 ${SERVER_ENV_FILE}：写入 BEECODEAI_SERVER_DATABASE_URL、BEECODEAI_SERVER_MEILISEARCH_URL、BEECODEAI_SERVER_MEILISEARCH_API_KEY 后重跑"
  for key in BEECODEAI_SERVER_DATABASE_URL BEECODEAI_SERVER_MEILISEARCH_URL BEECODEAI_SERVER_MEILISEARCH_API_KEY; do
    [ -n "$(env_get "$SERVER_ENV_FILE" "$key")" ] || fail config.only_server_incomplete "--only-server 需要 ${SERVER_ENV_FILE} 里的 ${key}；补上后重跑"
  done
  chmod 600 "$SERVER_ENV_FILE" 2>/dev/null || true
  EXTERNAL_NETWORK=$(env_get "$CONFIG_FILE" EXTERNAL_NETWORK)
fi

# 模式互换是允许的：只在检测到切换时提示数据源会变，由用户决定是否继续（不阻断）。
if [ -f "$COMPOSE_FILE" ]; then
  MODE_PREVIOUS=""
  if grep -q '^  postgres:$' "$COMPOSE_FILE" 2>/dev/null; then
    MODE_PREVIOUS=full
  elif grep -q 'config/server.env' "$COMPOSE_FILE" 2>/dev/null; then
    MODE_PREVIOUS=only-server
  fi
  MODE_CURRENT=full
  [ "$ONLY_SERVER" -eq 1 ] && MODE_CURRENT=only-server
  if [ -n "$MODE_PREVIOUS" ] && [ "$MODE_PREVIOUS" != "$MODE_CURRENT" ]; then
    if [ "$MODE_PREVIOUS" = "only-server" ]; then
      warn "这个部署上次是用 --only-server（外部数据库）装的，本次会切换到默认装法（内置数据库）；数据源会改变，原数据不会迁移。"
      warn "如果不打算切换，请带上 --only-server 重跑。"
    else
      warn "这个部署上次是用默认装法（内置数据库）装的，本次会切换到 --only-server（外部数据库）；数据源会改变，原数据不会迁移。"
      warn "如果不打算切换，请不带 --only-server 重跑。"
    fi
  fi
fi

# 身份：首装生成，之后复用；每次运行都不会变。
BEECODEAI_SERVER_ID=$(env_get "$CONFIG_FILE" BEECODEAI_SERVER_ID)
[ -n "$BEECODEAI_SERVER_ID" ] || BEECODEAI_SERVER_ID=$(random_hex 16)

# 上次"完整成功"的版本（只在成功运行末尾写）；失败尝试不会覆盖它。
INSTALLED_BUILD_ID=$(env_get "$CONFIG_FILE" INSTALLED_BUILD_ID)

CONFIG_PORT=$(env_get "$CONFIG_FILE" PORT)
PORT=${CONFIG_PORT:-9630}
OLD_PORT=$PORT
[ -n "$PORT_ARG" ] && PORT=$PORT_ARG
case "$PORT" in
  ""|*[!0-9]*) fail config.invalid_port "非法的端口：$PORT" ;;
esac
[ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || fail config.invalid_port "端口超出范围：$PORT"

# ---- 宿主端口选择 -----------------------------------------------------------
# 只读一次系统监听表，候选端口在内存集合里比对；不按端口逐个执行命令，也不扫全部端口。
# 命令缺失或读不到监听表时返回 1：调用方跳过检测，按默认/显式端口继续安装。
PORT_START=9630
PORT_SCAN_LIMIT=100
LISTENING_PORTS=""

port_of_address() {
  local tail
  case "$1" in
    *:*)
      tail=${1##*:}
      case "$tail" in
        *.*) printf '%s' "${1##*.}" ;;
        *) printf '%s' "$tail" ;;
      esac
      ;;
    *.*) printf '%s' "${1##*.}" ;;
  esac
}

load_listening_ports() {
  local output="" address port
  command -v awk >/dev/null 2>&1 || return 1
  LISTENING_PORTS=""
  case "$OS" in
    Darwin)
      command -v netstat >/dev/null 2>&1 || return 1
      output=$(netstat -an -p tcp 2>/dev/null || true)
      [ -n "$output" ] || return 1
      while IFS= read -r address; do
        port=$(port_of_address "$address")
        [ -n "$port" ] && LISTENING_PORTS+=" $port "
      done < <(printf '%s\n' "$output" | awk '$1 ~ /^tcp/ && $NF == "LISTEN" { print $4 }')
      ;;
    *)
      if command -v ss >/dev/null 2>&1; then
        output=$(ss -ltn 2>/dev/null || true)
      fi
      if [ -z "$output" ] && command -v netstat >/dev/null 2>&1; then
        output=$(netstat -an -p tcp 2>/dev/null || true)
        [ -n "$output" ] || return 1
        while IFS= read -r address; do
          port=$(port_of_address "$address")
          [ -n "$port" ] && LISTENING_PORTS+=" $port "
        done < <(printf '%s\n' "$output" | awk '$1 ~ /^tcp/ && $NF == "LISTEN" { print $4 }')
        return 0
      fi
      [ -n "$output" ] || return 1
      while IFS= read -r address; do
        port=$(port_of_address "$address")
        [ -n "$port" ] && LISTENING_PORTS+=" $port "
      done < <(printf '%s\n' "$output" | awk '$1 == "LISTEN" { print $4 }')
      ;;
  esac
  return 0
}

port_listening() {
  case "$LISTENING_PORTS" in
    *" $1 "*) return 0 ;;
    *) return 1 ;;
  esac
}

select_free_port() {
  local candidate=$PORT_START
  local last=$((PORT_START + PORT_SCAN_LIMIT - 1))
  while [ "$candidate" -le "$last" ]; do
    if ! port_listening "$candidate"; then
      printf '%s' "$candidate"
      return 0
    fi
    candidate=$((candidate + 1))
  done
  return 1
}

# 规则：重跑沿用配置端口；新装显式 --port 严格校验；显式 --public-url 不自动选、固定 9630；
# 其余新装从 9630 起找第一个没有监听的端口。监听表读不到时静默跳过，不阻断安装。
if [ -z "$CONFIG_PORT" ] && [ -z "$PORT_ARG" ]; then
  if [ -n "$PUBLIC_URL_ARG" ]; then
    PORT=$PORT_START
    if load_listening_ports && port_listening "$PORT"; then
      fail config.invalid_port "端口 $PORT 已被占用；换一个 --port 或先释放 $PORT"
    fi
  elif load_listening_ports; then
    SELECTED_PORT=$(select_free_port) || fail config.invalid_port "$PORT_START 起没有空闲端口；请用 --port 指定一个空闲端口"
    if [ "$SELECTED_PORT" != "$PORT_START" ]; then
      warn "端口 $PORT_START 已被占用，改用 $SELECTED_PORT"
    fi
    PORT=$SELECTED_PORT
  else
    PORT=$PORT_START
  fi
elif [ -n "$PORT_ARG" ] && [ "$PORT_ARG" != "$CONFIG_PORT" ]; then
  if load_listening_ports && port_listening "$PORT"; then
    fail config.invalid_port "端口 $PORT 已被占用；换一个 --port"
  fi
fi

# 访问地址：显式 / 复用旧地址 / 自动探测；source 与地址一起持久化。
PUBLIC_URL=$(env_get "$CONFIG_FILE" PUBLIC_URL)
PUBLIC_URL_AUTO=1
[ "$(env_get "$CONFIG_FILE" PUBLIC_URL_AUTO)" = "0" ] && PUBLIC_URL_AUTO=0
PUBLIC_URL_SOURCE=$(env_get "$CONFIG_FILE" PUBLIC_URL_SOURCE)
PUBLIC_URL_FALLBACK=0
if [ -n "$PUBLIC_URL_ARG" ]; then
  PUBLIC_URL=$PUBLIC_URL_ARG
  PUBLIC_URL_AUTO=0
  PUBLIC_URL_SOURCE=explicit
elif [ -z "$PUBLIC_URL" ]; then
  : # 下面探测
elif [ "$PORT" != "$OLD_PORT" ] && [ "$PUBLIC_URL_AUTO" = "1" ]; then
  PUBLIC_URL="" # 端口变了、地址是自动探测的：按新端口重建
elif [ "$PORT" != "$OLD_PORT" ]; then
  PUBLIC_URL_SOURCE=explicit
  warn "端口改成 $PORT 了，但访问地址是你显式指定的 ${PUBLIC_URL}，安装器不会自动改；要一起改就加 --public-url"
elif [ "$PUBLIC_URL_AUTO" = "0" ]; then
  PUBLIC_URL_SOURCE=explicit
fi
if [ -z "$PUBLIC_URL" ]; then
  HOST=""
  detect_public_host
  PUBLIC_URL_SOURCE=${DETECTED_SOURCE:-unknown}
  if [ -n "$HOST" ]; then
    PUBLIC_URL="http://$HOST:$PORT"
  else
    PUBLIC_URL="http://localhost:$PORT"
    PUBLIC_URL_FALLBACK=1
  fi
fi
case "$PUBLIC_URL" in
  http://*|https://*) ;;
  *) fail config.invalid_url "非法的访问地址：${PUBLIC_URL}（要以 http:// 或 https:// 开头）" ;;
esac
PUBLIC_URL=${PUBLIC_URL%/}
[ -n "$PUBLIC_URL_SOURCE" ] || PUBLIC_URL_SOURCE=unknown

# 本次运行开始时服务端在跑的版本；读不到就看上次完整成功的版本。
health_build_id() {
  local body
  # 只读身份：先走 liveness（不查库、2 秒够）。旧 Server 不认这个参数、会走完整 health
  # （可能查库，最坏 5 秒），所以失败后用 12 秒再读一次，别把慢库读成「读不到版本」。
  body=$(curl_local -fsS --max-time 2 -X POST -H 'content-type: application/json' \
    --data '{"probe":"liveness"}' "http://127.0.0.1:$PORT/api/server/health" 2>/dev/null) || body=""
  if [ -z "$body" ]; then
    body=$(curl_local -fsS --max-time 12 -X POST -H 'content-type: application/json' --data '{}' \
      "http://127.0.0.1:$PORT/api/server/health" 2>/dev/null) || return 1
  fi
  json_get "$body" /buildId || return 1
  [ "${JSON_TYPE:-}" = "string" ] || return 1
  printf '%s' "${JSON_VALUE:-}"
}
PREVIOUS_BUILD_ID=""
_health_build=$(health_build_id || true)
if [ -n "$_health_build" ]; then
  PREVIOUS_BUILD_ID=$_health_build
elif [ -n "$INSTALLED_BUILD_ID" ]; then
  PREVIOUS_BUILD_ID=$INSTALLED_BUILD_ID
fi

SECRET_KEY=$(env_get "$CONFIG_FILE" SECRET_KEY)
[ -n "$SECRET_KEY" ] || SECRET_KEY=$(random_hex 32)
BOOTSTRAP_CODE=$(env_get "$CONFIG_FILE" BOOTSTRAP_CODE)
[ -n "$BOOTSTRAP_CODE" ] || BOOTSTRAP_CODE=$(random_code)

# --only-server 没有本机依赖：不再生成数据库与 Meilisearch 口令（用不到，留着只会被当成外部库的口令）。
if [ "$ONLY_SERVER" -eq 1 ]; then
  env_set "$CONFIG_FILE" \
    "DEPLOYMENT=$DEPLOYMENT" \
    "PORT=$PORT" \
    "PUBLIC_URL=$PUBLIC_URL" \
    "PUBLIC_URL_AUTO=$PUBLIC_URL_AUTO" \
    "PUBLIC_URL_SOURCE=$PUBLIC_URL_SOURCE" \
    "BEECODEAI_SERVER_ID=$BEECODEAI_SERVER_ID" \
    "SECRET_KEY=$SECRET_KEY" \
    "BOOTSTRAP_CODE=$BOOTSTRAP_CODE" \
    "SERVER_BUILD_ID=$BUILD_ID"
else
  DB_PASSWORD=$(env_get "$CONFIG_FILE" DB_PASSWORD)
  [ -n "$DB_PASSWORD" ] || DB_PASSWORD=$(random_hex 24)
  MEILI_MASTER_KEY=$(env_get "$CONFIG_FILE" MEILI_MASTER_KEY)
  [ -n "$MEILI_MASTER_KEY" ] || MEILI_MASTER_KEY=$(random_hex 24)
  env_set "$CONFIG_FILE" \
    "DEPLOYMENT=$DEPLOYMENT" \
    "PORT=$PORT" \
    "PUBLIC_URL=$PUBLIC_URL" \
    "PUBLIC_URL_AUTO=$PUBLIC_URL_AUTO" \
    "PUBLIC_URL_SOURCE=$PUBLIC_URL_SOURCE" \
    "BEECODEAI_SERVER_ID=$BEECODEAI_SERVER_ID" \
    "DB_PASSWORD=$DB_PASSWORD" \
    "SECRET_KEY=$SECRET_KEY" \
    "MEILI_MASTER_KEY=$MEILI_MASTER_KEY" \
    "BOOTSTRAP_CODE=$BOOTSTRAP_CODE" \
    "SERVER_BUILD_ID=$BUILD_ID"
fi

# ---- 运行时、系统与磁盘（开始前状态）---------------------------------------

case "$OS" in
  Darwin) PLATFORM=macos ;;
  *) PLATFORM=linux ;;
esac
if [ "$OS" = "Linux" ] && grep -qi microsoft /proc/version 2>/dev/null; then
  PLATFORM=wsl
fi


OS_VALUE=$(os_value)
DISK_FREE_GB=$(disk_free_gb || true)

# 每次运行都上报开始：安装、升级、重跑一个都不漏；失败与否由后续 fail 行表达。
# 例外：--run-as 的部署段不再发 start（root 段已经在准备 Docker 之前发过）。
if [ "$DEPLOY_STAGE" -eq 0 ]; then
  report_start
fi


# ---- Docker 可用性判定 -------------------------------------------------------

docker_usable() {
  docker_bin_ok && command "$ENGINE_BIN" info >/dev/null 2>&1 && docker_compose_ok
}

no_docker_message() {
  if docker_bin_ok; then
    if [ "$OS" = "Darwin" ]; then
      fail docker.not_running "有 docker 命令但连不上（Docker Desktop 或 OrbStack 没启动）。启动后重跑这条命令"
    fi
    if [ "$ENGINE" = "docker" ]; then
      fail docker.not_running "有 docker 命令但连不上（没启动或没权限）。启动 Docker；如果权限不足，执行 sudo usermod -aG docker $(id -un) 后重新登录，再重跑这条命令"
    fi
    fail docker.not_running "有 ${ENGINE_BIN} 命令但连不上（没启动或没权限）。启动后重跑这条命令"
  fi
  if [ "$OS" = "Darwin" ]; then
    fail docker.missing "没有检测到 Docker。请先安装并启动 Docker Desktop 或 OrbStack，再重跑这条命令"
  fi
  fail docker.missing "没有检测到 Docker（未安装）。请先装好 Docker Engine + Compose v2，再重跑这条命令"
}

# podman 固定 rootful：rootless 是另一套存储、默认没有 linger，退出登录/重启后容器不会回来。
if [ "$ENGINE" = "podman" ] && [ -n "$SUDO" ] && [ "$DOCKER_SUDO" -eq 0 ] && sudo_docker_ok; then
  DOCKER_SUDO=1
fi

if ! docker_usable; then
  if docker_bin_ok && ! docker_compose_ok; then
    if [ "$ENGINE" = "podman" ]; then
      fail docker.compose_missing "检测到的是 podman，但 podman compose 不可用（版本太旧或缺少 compose provider）。请执行 sudo dnf update -y podman && sudo dnf install -y podman-compose 后重跑（TencentOS 3 先 sudo dnf install -y epel-release）；想改用 Docker：先 sudo dnf remove -y podman-docker 再重跑，安装器不会自动卸载它"
    fi
    ensure_compose_plugin || true
    docker_compose_ok || fail docker.compose_missing "Docker 在运行，但缺 Compose v2 插件，自动补装失败。请先装好 docker-compose-plugin 后重跑"
  fi
  if docker_bin_ok; then
    if sudo_docker_ok; then
      DOCKER_SUDO=1
      warn_engine_sudo
    else
      no_docker_message
    fi
  else
    if [ "$OS" = "Darwin" ]; then
      no_docker_message
    fi
    install_docker
  fi
fi
docker_usable || { [ "$DOCKER_SUDO" -eq 1 ] && sudo_docker_ok; } || no_docker_message

# podman 只在能用 sudo 时切到 rootful；rootless 时重启后容器不会自动恢复，必须让用户知道。
if [ "$ENGINE" = "podman" ] && [ "$DOCKER_SUDO" -eq 0 ] && [ "$(id -u)" -ne 0 ]; then
  warn "当前使用的是 rootless podman（没有用 sudo 切到 rootful）：退出登录或重启后容器不会自动恢复。需要开机恢复请配置 sudo 以 rootful 运行，或按文档手工配置 systemd 用户服务。"
fi

# ---- 容器配额 ---------------------------------------------------------------
# 用 docker_ 而不是直接调用：没有引擎权限时脚本走 sudo（DOCKER_SUDO=1）。
# 总预算按引擎实际可用内存的 85% 算，Meilisearch 拿一半、Postgres 与 Server 各拿四分之一
# （后两者同额，实测占用也在同一量级）。内存上限是天花板不是预留，紧了不会报错只会慢。
if [ "$ENGINE" = "podman" ]; then
  MEM_FMT='{{.Host.MemTotal}}'
  CPU_FMT='{{.Host.CPUs}}'
else
  MEM_FMT='{{.MemTotal}}'
  CPU_FMT='{{.NCPU}}'
fi
MEM_TOTAL=$(docker_ info --format "$MEM_FMT" 2>/dev/null || true)
NCPU=$(docker_ info --format "$CPU_FMT" 2>/dev/null || true)
case "$MEM_TOTAL" in ''|*[!0-9]*) fail docker.info_failed "无法读取容器引擎可用内存（${ENGINE} info 失败）" ;; esac
case "$NCPU" in ''|*[!0-9]*) fail docker.info_failed "无法读取容器引擎可用 CPU 数（${ENGINE} info 失败）" ;; esac
RAM_MB=$(( MEM_TOTAL / 1024 / 1024 ))
round64() { echo $(( $1 / 64 * 64 )); }

BUDGET=$(( RAM_MB * 85 / 100 ))
MEILI_MB=$(round64 $(( BUDGET / 2 )))
[ "$MEILI_MB" -lt 320 ] && MEILI_MB=320
[ "$MEILI_MB" -gt 8192 ] && MEILI_MB=8192
# 1 GiB 级机器再压一档，保证三容器上限之和不把系统挤死。
[ "$RAM_MB" -lt 1024 ] && MEILI_MB=256
MEILI_MEM="${MEILI_MB}M"

MID_MB=$(round64 $(( BUDGET / 4 )))
[ "$MID_MB" -lt 256 ] && MID_MB=256
[ "$MID_MB" -gt 2048 ] && MID_MB=2048
MID_MEM="${MID_MB}M"

# 每个索引线程固定预留 150 MiB。线程数同时受核数与内存上限约束，
# 否则小内存容器一重建就被固定缓冲撑爆（320M 上限 + 4 线程 = 600M，实测 OOM kill）。
THREADS_CAP=$(( MEILI_MB * 40 / 100 / 150 ))
[ "$THREADS_CAP" -lt 1 ] && THREADS_CAP=1
MEILI_THREADS=$(( NCPU / 2 ))
[ "$MEILI_THREADS" -lt 1 ] && MEILI_THREADS=1
[ "$MEILI_THREADS" -gt 8 ] && MEILI_THREADS=8
[ "$MEILI_THREADS" -gt "$THREADS_CAP" ] && MEILI_THREADS=$THREADS_CAP
MEILI_CPUS=$MEILI_THREADS
MID_CPUS=$(( NCPU / 4 ))
[ "$MID_CPUS" -lt 1 ] && MID_CPUS=1

# --only-server 的外部网络要等 Docker 可用之后才判得了。
if [ "$ONLY_SERVER" -eq 1 ] && [ -n "$EXTERNAL_NETWORK" ] && ! docker_ network inspect "$EXTERNAL_NETWORK" >/dev/null 2>&1; then
  fail config.external_network_missing "Docker 网络 $EXTERNAL_NETWORK 不存在：检查 config/deploy.env 的 EXTERNAL_NETWORK"
fi

# ---- 镜像与 compose（实现在 compose-stack.sh）----------------------------------
prepare_compose_file
start_stack

# ---- 本机接入器 -----------------------------------------------------------

DAEMON_STATUS=""
DAEMON_CODE=""
DAEMON_HINT="修好后重跑本命令即可补装"
DAEMON_LOG=""
DAEMON_FATAL=0
if [ "$OS" = "Darwin" ]; then
  DAEMON_SERVICE_LOG="$HOME/.beecodeai-$DEPLOYMENT/logs/"
else
  if [ -n "$SUDO" ]; then DAEMON_SERVICE_LOG="$SUDO journalctl -u beecodeai-daemon-$DEPLOYMENT -n 100"; else DAEMON_SERVICE_LOG="journalctl -u beecodeai-daemon-$DEPLOYMENT -n 100"; fi
fi
DAEMON_SERVER_LOG="$ENGINE_BIN logs beecodeai-server-$DEPLOYMENT --tail 100"
if [ "$DOCKER_SUDO" -eq 1 ]; then
  if [ -n "$SUDO" ]; then DAEMON_SERVER_LOG="$SUDO $DAEMON_SERVER_LOG"; fi
fi

DAEMON_OK=1
if [ "$INSTALL_DAEMON" -eq 1 ]; then
  install_local_daemon || DAEMON_OK=0
fi

# 全流程成功才算装成：标记在结果页之前落盘，用户停在结果页按 Ctrl-C 也仍是成功。
SUCCESS_MESSAGE=""
if [ "$INSTALL_DAEMON" -eq 0 ] || [ "$DAEMON_OK" -eq 1 ]; then
  env_set "$CONFIG_FILE" "INSTALLED_BUILD_ID=$BUILD_ID"
  SUCCESS=1
  # 成功 end 在结果页之前发；失败分支不会走到这里，保证每次运行最多一条 end。
  SUCCESS_MESSAGE=$(report_end success) || SUCCESS_MESSAGE=""
fi

# ---- 输出 -------------------------------------------------------------------

SLEEP_HINT="这台电脑睡眠或关机后，服务会停止"
if [ "$OS" = "Darwin" ]; then
  SLEEP_HINT="这台 Mac 睡眠或关机后，服务会停止"
fi

log ""
if [ "$INSTALL_DAEMON" -eq 1 ] && [ "$DAEMON_FATAL" -eq 1 ]; then
  log "安装失败"
elif [ "$INSTALL_DAEMON" -eq 1 ] && [ "$DAEMON_OK" -eq 0 ]; then
  log "服务端已就绪"
else
  log "${SUCCESS_MESSAGE:-安装完成}"
fi
log ""
log "  访问地址  $PUBLIC_URL"
log "  登录码    ${BOOTSTRAP_CODE}（仅在还没有设置管理员密码时有效）"
if [ "$INSTALL_DAEMON" -eq 1 ]; then
  log "  接入器  $DAEMON_STATUS"
fi
log "  下一步    浏览器打开访问地址，输入登录码，设置管理员密码"
log ""
if [ "$ONLY_SERVER" -eq 1 ]; then
  log "  配置目录  ${CONFIG_FILE}、${SERVER_ENV_FILE}（含数据库与搜索连接信息，请勿删除）"
else
  log "  配置目录  ${CONFIG_FILE}（含数据库口令和主密钥，请勿删除）"
fi
log "  版本      $BUILD_ID"
log "  升级      重跑本命令"
log "  提示      $SLEEP_HINT"
if [ "$PUBLIC_URL_FALLBACK" -eq 1 ]; then
  log ""
  log "  提示      没探测到局域网地址，现在只能本机访问；要让其他电脑或手机访问，重跑并加 --public-url"
fi
if [ "$OS" = "Linux" ] && [ "$PUBLIC_URL_SOURCE" != "localhost" ]; then
  log ""
  if [ "$PUBLIC_URL_SOURCE" = "cloud-metadata" ]; then
    log "  打不开？  云主机要在安全组放行入方向 TCP ${PORT}（阿里云/腾讯云控制台 → 安全组）；本机防火墙（firewalld/ufw）也要放行"
  else
    log "  打不开？  其他机器访问时，检查本机防火墙（firewalld/ufw）是否放行 TCP ${PORT}；如果这台是云主机，还要在安全组放行"
  fi
fi
if [ "$INSTALL_DAEMON" -eq 1 ] && { [ "$DAEMON_FATAL" -eq 1 ] || [ "$DAEMON_OK" -eq 0 ]; }; then
  log ""
  if [ -n "$DAEMON_HINT" ]; then
    log "  $DAEMON_HINT"
  fi
  if [ -n "$DAEMON_LOG" ]; then
    log "  日志      $DAEMON_LOG"
  fi
  log ""
  if [ "$DAEMON_FATAL" -eq 1 ]; then
    report_failure server.unreachable "$DAEMON_STATUS"
    exit 1
  fi
  report_failure "${DAEMON_CODE:-daemon.bootstrap_failed}" "$DAEMON_STATUS"
  exit 2
fi
log ""
