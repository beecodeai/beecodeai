#!/usr/bin/env bash
# BeeCodeAI 一键安装器：起服务端 + PostgreSQL + Meilisearch，并在本机装好守护进程，打印访问地址和登录码。
# --only-server 只起服务端：PostgreSQL / Meilisearch 用 config/server.env 里配置的现有服务，不装本机守护进程。
#
# 用法：
#   curl -fsSL https://code.ezboti.com/install.sh -o /tmp/beecodeai-install.sh
#   bash /tmp/beecodeai-install.sh [--deployment <代号>] [--port <端口>] [--public-url <URL>] [--no-daemon] [--only-server]
#
# 说明：不需要 root；只有「装 Docker」「Docker 权限不足改走 sudo」「安装本机守护进程」会用到 sudo。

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

# 构建时替换的常量（不要手工改）。
BUILD_ID="__BUILD_ID__"
IMAGE_REGISTRY="__IMAGE_REGISTRY__"
POSTGRES_IMAGE="__POSTGRES_IMAGE__"
MEILISEARCH_IMAGE="__MEILISEARCH_IMAGE__"
SERVER_IMAGE="beecodeai-server:${BUILD_ID}"

usage() {
  cat <<USAGE
一键安装 BeeCodeAI（服务端 + PostgreSQL + Meilisearch + 本机守护进程）。

用法：
  bash install-quick.sh [参数]
  bash install-quick.sh --only-server    只起服务端，PostgreSQL 与 Meilisearch 用现有服务

参数：
  --deployment <代号>   部署代号，默认 prod；目录 ~/deploy/beecodeai-<代号>/
  --port <端口>         服务端端口，默认 9630
  --public-url <URL>    对外访问地址，默认自动探测
  --no-daemon           不安装也不升级本机守护进程；PostgreSQL / Meilisearch / 服务端照常
  --only-server         不启动 PostgreSQL / Meilisearch，连接 config/server.env 里配置的现有服务；
                        也不安装本机守护进程（隐含 --no-daemon）
  --install-docker      只安装 Docker 并退出（macOS 不支持）
  -h, --help            显示本帮助

退出码：
  0  服务端已就绪（默认装法还要求守护进程已装好；--no-daemon、--only-server，或已认领但本机从没装过守护进程时也是 0）
  1  安装失败，服务端没有就绪或访问不到
  2  服务端已就绪、可以登录使用，但本机守护进程该装却没装好（按提示重跑即可补装）

说明：
  不需要 root；只有装 Docker、安装本机守护进程（systemd / launchd 服务）、或 Docker 权限不足时会用到 sudo。
  带参数重跑 = 升级/重配置；不带参数重跑沿用 config/deploy.env 里的值。
  已装过守护进程时重跑 = 重装/升级守护进程（不改配置，重新拉起服务）。
  默认装法与 --only-server 互换时，会把上一次由本安装器创建的 PostgreSQL / Meilisearch 容器移除
  （命名数据卷保留；切回默认装法会复用原卷）。
  --only-server 装完会等 /api/server/health 就绪再打印结果；数据库或搜索连不上时直接失败。
USAGE
}

log() { printf '%s\n' "$*"; }
warn() { printf '提示：%s\n' "$*" >&2; }
fail() { printf '安装失败：%s\n' "$*" >&2; exit 1; }

# 原始参数：sudo 重入时要原样带过去（下面解析会把 $@ 消费掉）。
ORIG_ARGS=("$@")

DEPLOYMENT_ARG=""
PORT_ARG=""
PUBLIC_URL_ARG=""
INSTALL_DOCKER_ONLY=0
INSTALL_DAEMON=1
ONLY_SERVER=0

while [ $# -gt 0 ]; do
  case "$1" in
    --deployment) DEPLOYMENT_ARG=${2:-}; [ -n "$DEPLOYMENT_ARG" ] || fail "--deployment 需要一个值"; shift 2 ;;
    --port) PORT_ARG=${2:-}; [ -n "$PORT_ARG" ] || fail "--port 需要一个值"; shift 2 ;;
    --public-url) PUBLIC_URL_ARG=${2:-}; [ -n "$PUBLIC_URL_ARG" ] || fail "--public-url 需要一个值"; shift 2 ;;
    --no-daemon) INSTALL_DAEMON=0; shift ;;
    --only-server) ONLY_SERVER=1; INSTALL_DAEMON=0; shift ;;
    --install-docker) INSTALL_DOCKER_ONLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; fail "未知参数：$1" ;;
  esac
done

# ---- 基本环境 ---------------------------------------------------------------

OS=$(uname -s)
case "$OS" in
  Linux|Darwin) ;;
  *) fail "不支持的系统：${OS}（只支持 Linux 与 macOS）" ;;
esac

if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_USER:-}" ] && [ "${SUDO_USER}" != "root" ]; then
  # 习惯性 sudo 进来的，切回真实用户跑，避免部署目录落在 /root。
  exec sudo -u "$SUDO_USER" -H bash "$0" "${ORIG_ARGS[@]}"
fi
if [ "$(id -u)" -eq 0 ] && [ -z "${SUDO_USER:-}" ]; then
  fail "请不要用 root 直接运行；用普通用户执行 bash $0"
fi

ARCH=$(uname -m)
case "$ARCH" in
  x86_64|amd64) IMAGE_ARCH=amd64 ;;
  aarch64|arm64) IMAGE_ARCH=arm64 ;;
  *) fail "不支持的 CPU 架构：$ARCH" ;;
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

# 所有 docker 调用都走这里；需要 root 时自动加 sudo。
docker_() {
  if [ "$DOCKER_SUDO" -eq 1 ]; then
    command sudo docker "$@"
  else
    command docker "$@"
  fi
}

docker_bin_ok() { command -v docker >/dev/null 2>&1; }

docker_user_ok() {
  docker_bin_ok || return 1
  command docker info >/dev/null 2>&1 || return 1
  command docker compose version >/dev/null 2>&1 || return 1
}

# 能否用 sudo 跑 docker。sudo 要密码时，只有交互终端才去问（非终端环境不挂住）。
sudo_docker_ok() {
  docker_bin_ok || return 1
  command -v sudo >/dev/null 2>&1 || return 1
  if command sudo -n docker info >/dev/null 2>&1; then
    command sudo -n docker compose version >/dev/null 2>&1
    return $?
  fi
  [ -t 0 ] || return 1
  command sudo docker info >/dev/null 2>&1 || return 1
  command sudo docker compose version >/dev/null 2>&1
}

# ---- Docker 安装（函数内联，不拆文件）---------------------------------------

install_docker() {
  if [ "$OS" = "Darwin" ]; then
    fail "macOS 不支持自动装 Docker，请先装 Docker Desktop 或 OrbStack 再重跑"
  fi
  command -v sudo >/dev/null 2>&1 || fail "装 Docker 需要 sudo，但系统里没有 sudo"
  if command -v apt-get >/dev/null 2>&1 && [ -r /etc/os-release ]; then
    install_docker_apt
  elif command -v dnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1; then
    install_docker_rpm
  else
    fail "没有检测到 Docker。请先自己装好 Docker Engine + Compose v2，再重跑这条命令"
  fi
  if docker_user_ok; then
    DOCKER_SUDO=0
  elif sudo_docker_ok; then
    DOCKER_SUDO=1
    warn "当前用户没有 Docker 权限，本次用 sudo 运行 Docker；以后想免 sudo，执行 sudo usermod -aG docker $USER 后重新登录"
  else
    fail "Docker 装完了但起不来，请检查 docker 服务后重跑"
  fi
}

# ---- 临时补充源：只对本次命令生效，不改用户配置 ---------------------------------

APT_TMP_SOURCE=""
DNF_TMP_REPODIR=""

cleanup_temp_sources() {
  [ -n "${APT_TMP_SOURCE:-}" ] && rm -f "$APT_TMP_SOURCE" 2>/dev/null
  [ -n "${DNF_TMP_REPODIR:-}" ] && rm -rf "$DNF_TMP_REPODIR" 2>/dev/null
  APT_TMP_SOURCE=""
  DNF_TMP_REPODIR=""
}
trap cleanup_temp_sources EXIT HUP INT TERM

# 生成 apt 临时源文件：$1=发行版id $2=codename $3=是否带 docker 源 $4=docker keyring
apt_temp_source() {
  local id="$1" codename="$2" with_docker="$3" keyring="$4" file="${5:-}"
  [ -n "$file" ] || file=$(mktemp "${TMPDIR:-/tmp}/beecodeai-apt.XXXXXX")
  case "$id" in
    ubuntu)
      printf "deb https://mirrors.aliyun.com/ubuntu %s main universe\n" "$codename" >"$file"
      printf "deb https://mirrors.aliyun.com/ubuntu %s-updates main universe\n" "$codename" >>"$file"
      ;;
    *)
      printf "deb https://mirrors.aliyun.com/debian %s main\n" "$codename" >"$file"
      printf "deb https://mirrors.aliyun.com/debian %s-updates main\n" "$codename" >>"$file"
      ;;
  esac
  if [ "$with_docker" = "1" ]; then
    printf "deb [arch=%s signed-by=%s] https://mirrors.aliyun.com/docker-ce/linux/%s %s stable\n" \
      "$(dpkg --print-architecture)" "$keyring" "$id" "$codename" >>"$file"
  fi
  printf "%s" "$file"
}

# 带临时源参数的 apt-get / dnf 调用
apt_run() {
  # Error-Mode=any 只对 update 有意义：默认情况下 apt 对不可达源只告警、返回 0
  local err_mode=""
  if [ "${1:-}" = "update" ]; then err_mode="-o APT::Update::Error-Mode=any"; fi
  if [ -n "${APT_TMP_SOURCE:-}" ]; then
    sudo env DEBIAN_FRONTEND=noninteractive apt-get "$@" $err_mode \
      -o "Dir::Etc::sourcelist=$APT_TMP_SOURCE" -o Dir::Etc::sourceparts=- \
      -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20 -o Acquire::Retries=1
  else
    sudo env DEBIAN_FRONTEND=noninteractive apt-get "$@" $err_mode \
      -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20 -o Acquire::Retries=1
  fi
}

install_docker_apt() {
  # shellcheck disable=SC1091
  . /etc/os-release
  local id=${ID:-} codename=${VERSION_CODENAME:-} mirror key
  case "$id" in
    ubuntu|debian) ;;
    *) fail "没有检测到 Docker。请先自己装好 Docker Engine + Compose v2，再重跑这条命令" ;;
  esac
  if [ -z "$codename" ] && [ -n "${UBUNTU_CODENAME:-}" ]; then codename=$UBUNTU_CODENAME; fi
  [ -n "$codename" ] || fail "没有检测到 Docker。请先自己装好 Docker Engine + Compose v2，再重跑这条命令"
  mirror="https://mirrors.aliyun.com/docker-ce/linux/${id}"

  # 1) 先用用户自己的源，45 秒总时长上限；慢或卡住就切阿里云临时补充源
  log "更新软件源索引…"
  if ! timeout -k 5 45 sudo env DEBIAN_FRONTEND=noninteractive apt-get update -qq \
    -o APT::Update::Error-Mode=any \
    -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20 -o Acquire::Retries=1; then
    # timeout 杀的是 sudo，apt-get 可能是它的子进程；确认没有残留，避免占着 dpkg 锁
    sudo pkill -f "apt-get update" >/dev/null 2>&1 || true
    sleep 1
    log "提示：系统软件源较慢，改用备用镜像…"
    # 阿里云是硬依赖（docker-ce 只有它有），这条不通就直接失败，不再回退用户源
    APT_TMP_SOURCE=$(apt_temp_source "$id" "$codename" 0 "")
    apt_run update -qq || fail "无法访问阿里云镜像（docker-ce 源），Docker 装不上。请检查网络后重跑"
  fi

  # 2) 前置包
  if ! apt_run install -y -qq ca-certificates curl gnupg; then
    fail "安装 ca-certificates / curl / gnupg 失败。请检查网络（系统软件源或阿里云镜像）后重跑"
  fi

  # 3) docker key → keyring（签名校验不关）
  key=$(mktemp)
  curl -fsSL --connect-timeout 10 --max-time 60 "${mirror}/gpg" -o "$key" || { rm -f "$key"; fail "下载 docker-ce GPG key 失败（阿里云镜像不可达？）。请检查网络后重跑"; }
  sudo install -m 0755 -d /etc/apt/keyrings
  sudo gpg --dearmor --yes -o /etc/apt/keyrings/docker.gpg "$key" 2>/dev/null || sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg "$key"
  rm -f "$key"
  sudo chmod a+r /etc/apt/keyrings/docker.gpg

  # 4) 持久 docker 源（供以后 apt upgrade 更新 docker）
  printf "deb [arch=%s signed-by=/etc/apt/keyrings/docker.gpg] %s %s stable\n" \
    "$(dpkg --print-architecture)" "$mirror" "$codename" | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null

  # 5) 若正在用备用源，把 docker 源也加进临时文件（校验收紧，仍带 signed-by）
  if [ -n "${APT_TMP_SOURCE:-}" ]; then
    apt_temp_source "$id" "$codename" 1 /etc/apt/keyrings/docker.gpg "$APT_TMP_SOURCE" >/dev/null
  fi
  apt_run update -qq || fail "添加 docker-ce 源后 apt-get update 失败（阿里云镜像不可达？）。请检查网络后重跑"

  log "安装 Docker（${id} / ${codename}）…"
  apt_run install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin \
    || fail "安装 docker-ce 失败（阿里云镜像不可达？）。请检查网络后重跑"
  cleanup_temp_sources
  start_docker_service
}

install_docker_rpm() {
  local id="" major="" base="centos" distro_url="" appstream_url="" repo pm gpgkey
  if [ -r /etc/os-release ]; then
    # shellcheck disable=SC1091
    . /etc/os-release
    id=${ID:-}
    major=${VERSION_ID%%.*}
  fi
  case "$id" in
    centos|rocky|almalinux|ol) base=centos ;;
    rhel) base=rhel ;;
    *) fail "没有检测到 Docker。请先自己装好 Docker Engine + Compose v2，再重跑这条命令" ;;
  esac
  case "$major" in
    ""|*[!0-9]*) fail "没有检测到 Docker。请先自己装好 Docker Engine + Compose v2，再重跑这条命令" ;;
  esac
  repo="https://mirrors.aliyun.com/docker-ce/linux/${base}/${major}/$(uname -m)/stable"

  # 备用镜像的发行版仓库路径（RHEL 没有公开镜像，走回退）
  case "$id" in
    centos)
      distro_url="https://mirrors.aliyun.com/centos-stream/${major}-stream/BaseOS/$(uname -m)/os/"
      appstream_url="https://mirrors.aliyun.com/centos-stream/${major}-stream/AppStream/$(uname -m)/os/"
      ;;
    rocky)
      distro_url="https://mirrors.aliyun.com/rockylinux/${major}/BaseOS/$(uname -m)/os/"
      appstream_url="https://mirrors.aliyun.com/rockylinux/${major}/AppStream/$(uname -m)/os/"
      ;;
    almalinux)
      distro_url="https://mirrors.aliyun.com/almalinux/${major}/BaseOS/$(uname -m)/os/"
      appstream_url="https://mirrors.aliyun.com/almalinux/${major}/AppStream/$(uname -m)/os/"
      ;;
    *) distro_url="" ;;
  esac

  case "$id" in
    rocky) gpgkey="file:///etc/pki/rpm-gpg/RPM-GPG-KEY-rocky" ;;
    almalinux) gpgkey="file:///etc/pki/rpm-gpg/RPM-GPG-KEY-AlmaLinux" ;;
    *) gpgkey="file:///etc/pki/rpm-gpg/RPM-GPG-KEY-centosofficial" ;;
  esac

  if command -v dnf >/dev/null 2>&1; then pm=dnf; else pm=yum; fi

  sudo -v 2>/dev/null || true
  # 1) 用户自己的源，45 秒总时长上限
  log "更新软件源索引…"
  if ! timeout -k 5 45 sudo "$pm" makecache -q \
    --setopt=timeout=20 --setopt=retries=1; then
    log "提示：系统软件源较慢，改用备用镜像…"
    # 阿里云是硬依赖（docker-ce 只有它有），这条不通就直接失败，不再回退用户源
    if [ -z "$distro_url" ]; then
      fail "${id} 没有阿里云发行版镜像，无法改用备用镜像。请先修好系统软件源后重跑"
    fi
    DNF_TMP_REPODIR=$(mktemp -d "${TMPDIR:-/tmp}/beecodeai-dnf.XXXXXX")
    {
      printf "[beecodeai-baseos]\nname=aliyun baseos\nbaseurl=%s\ngpgcheck=1\ngpgkey=%s\nenabled=1\n" "$distro_url" "$gpgkey"
      if [ -n "$appstream_url" ]; then
        printf "[beecodeai-appstream]\nname=aliyun appstream\nbaseurl=%s\ngpgcheck=1\ngpgkey=%s\nenabled=1\n" "$appstream_url" "$gpgkey"
      fi
      printf "[docker-ce-stable]\nname=docker ce aliyun\nbaseurl=%s\nenabled=1\ngpgcheck=1\ngpgkey=https://mirrors.aliyun.com/docker-ce/linux/%s/gpg\n" "$repo" "$base"
    } >"${DNF_TMP_REPODIR}/beecodeai.repo"
    sudo "$pm" --setopt=reposdir="$DNF_TMP_REPODIR" --setopt=timeout=20 --setopt=retries=1 makecache -q \
      || fail "无法访问阿里云镜像（docker-ce 源），Docker 装不上。请检查网络后重跑"
  fi

  # 2) 持久 docker 源（供以后 dnf upgrade 更新 docker）
  sudo tee /etc/yum.repos.d/docker-ce.repo >/dev/null <<REPO
[docker-ce-stable]
name=Docker CE Stable
baseurl=${repo}
enabled=1
gpgcheck=1
gpgkey=https://mirrors.aliyun.com/docker-ce/linux/${base}/gpg
REPO

  # 3) 装
  log "安装 Docker（${id} ${major}）…"
  if [ -n "${DNF_TMP_REPODIR:-}" ]; then
    sudo "$pm" --setopt=reposdir="$DNF_TMP_REPODIR" --setopt=timeout=20 --setopt=retries=1 \
      install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin \
      || fail "安装 docker-ce 失败（阿里云镜像不可达？）。请检查网络后重跑"
  else
    sudo "$pm" --setopt=timeout=20 --setopt=retries=1 \
      install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin \
      || fail "安装 docker-ce 失败（阿里云镜像不可达？）。请检查网络后重跑"
  fi
  cleanup_temp_sources
  start_docker_service
}

start_docker_service() {
  if command -v systemctl >/dev/null 2>&1; then
    sudo systemctl enable --now docker >/dev/null 2>&1 || sudo systemctl start docker >/dev/null 2>&1 || true
  elif command -v service >/dev/null 2>&1; then
    sudo service docker start >/dev/null 2>&1 || true
  fi
  local i
  i=0
  while [ "$i" -lt 30 ]; do
    if command sudo -n docker info >/dev/null 2>&1; then return 0; fi
    sleep 1
    i=$((i + 1))
  done
  # 20 秒内 sudo -n 仍不通，多半是密码缓存过期；交互终端再问一次
  if [ -t 0 ]; then
    command sudo docker info >/dev/null 2>&1 && return 0
  fi
  return 1
}

if [ "$INSTALL_DOCKER_ONLY" -eq 1 ]; then
  if docker_user_ok; then
    log "Docker 已经可用，不需要安装。"
    exit 0
  fi
  install_docker
  log "Docker 已就绪。"
  exit 0
fi

# ---- Docker 可用性判定 -------------------------------------------------------

docker_compose_ok() {
  command docker compose version >/dev/null 2>&1
}

docker_usable() {
  docker_bin_ok && command docker info >/dev/null 2>&1 && docker_compose_ok
}

no_docker_message() {
  if [ "$OS" = "Darwin" ]; then
    fail "没有检测到 Docker。请先安装并启动 Docker Desktop 或 OrbStack，再重跑这条命令"
  fi
  fail "没有检测到 Docker（未安装或没启动）。请先装好并启动 Docker Engine + Compose v2，再重跑这条命令"
}

if ! docker_usable; then
  if docker_bin_ok && ! docker_compose_ok; then
    fail "Docker 在运行，但缺 Compose v2 插件，请先装好 Docker Compose v2 再重跑"
  fi
  if docker_bin_ok; then
    if sudo_docker_ok; then
      DOCKER_SUDO=1
      warn "当前用户没有 Docker 权限，本次用 sudo 运行 Docker；以后想免 sudo，执行 sudo usermod -aG docker $USER 后重新登录"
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

# ---- 容器配额 ---------------------------------------------------------------
# 用 docker_ 而不是 docker：没有 Docker 权限时脚本走 sudo（DOCKER_SUDO=1）。
# 总预算按 Docker 实际可用内存的 85% 算，Meilisearch 拿一半、Postgres 与 Server 各拿四分之一
# （后两者同额，实测占用也在同一量级）。内存上限是天花板不是预留，紧了不会报错只会慢。
MEM_TOTAL=$(docker_ info --format '{{.MemTotal}}' 2>/dev/null || true)
NCPU=$(docker_ info --format '{{.NCPU}}' 2>/dev/null || true)
case "$MEM_TOTAL" in ''|*[!0-9]*) fail "无法读取 Docker 可用内存（docker info 失败）" ;; esac
case "$NCPU" in ''|*[!0-9]*) fail "无法读取 Docker 可用 CPU 数（docker info 失败）" ;; esac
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

# ---- 部署根与配置 -----------------------------------------------------------

DEPLOYMENT=${DEPLOYMENT_ARG:-prod}
case "$DEPLOYMENT" in
  ""|*[!a-z0-9-]*) fail "非法的部署代号：${DEPLOYMENT}（只能用小写字母、数字、连字符）" ;;
  [a-z0-9]*) ;;
  *) fail "非法的部署代号：${DEPLOYMENT}（要以小写字母或数字开头）" ;;
esac
[ "${#DEPLOYMENT}" -le 31 ] || fail "部署代号太长：${DEPLOYMENT}（最多 31 个字符）"

DEPLOY_ROOT="$HOME/deploy/beecodeai-$DEPLOYMENT"
CONFIG_DIR="$DEPLOY_ROOT/config"
CONFIG_FILE="$CONFIG_DIR/deploy.env"
COMPOSE_FILE="$DEPLOY_ROOT/compose.yaml"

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

random_hex() { od -An -N "$1" -tx1 /dev/urandom | tr -d ' \n'; }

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

detect_public_host() {
  local host="" ts iface
  ts=$(tailscale_bin)
  if [ -n "$ts" ]; then
    host=$("$ts" status --json 2>/dev/null | sed -n 's/.*"DNSName"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | sed -n '1p')
    [ "$host" = "null" ] && host=""
    host=${host%.}
  fi
  if [ -z "$host" ] && [ "$OS" = "Linux" ] && command -v ip >/dev/null 2>&1; then
    host=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i=1;i<=NF;i++) if ($i=="src") print $(i+1)}' | sed -n '1p')
  fi
  if [ -z "$host" ] && [ "$OS" = "Darwin" ] && command -v route >/dev/null 2>&1; then
    iface=$(route -n get default 2>/dev/null | awk '/interface:/{print $2}' | sed -n '1p')
    if [ -n "$iface" ] && command -v ipconfig >/dev/null 2>&1; then
      host=$(ipconfig getifaddr "$iface" 2>/dev/null)
    fi
  fi
  if [ -z "$host" ] && command -v ip >/dev/null 2>&1; then
    host=$(ip -4 addr show scope global 2>/dev/null | awk '/inet /{print $2}' | cut -d/ -f1 | sed -n '1p')
  fi
  if [ -z "$host" ] && command -v ifconfig >/dev/null 2>&1; then
    host=$(ifconfig 2>/dev/null | awk '/inet /{print $2}' | grep -v '^127\.' | sed -n '1p')
  fi
  printf '%s' "$host"
}

# ---- 配置生成 ---------------------------------------------------------------

# 旧组件安装器以 root 创建 config/。这里先给出能照做的提示，而不是让后面的重定向报「权限不够」。
if [ -d "$CONFIG_DIR" ] && { [ ! -r "$CONFIG_DIR" ] || [ ! -x "$CONFIG_DIR" ]; }; then
  fail "配置目录不可读（旧安装器以 root 创建）：先执行 sudo chown -R $(id -un): $CONFIG_DIR 再重跑"
fi

mkdir -p "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR" 2>/dev/null || true
[ -f "$CONFIG_FILE" ] || { : >"$CONFIG_FILE"; chmod 600 "$CONFIG_FILE"; }

SERVER_ENV_FILE="$CONFIG_DIR/server.env"
EXTERNAL_NETWORK=""
if [ "$ONLY_SERVER" -eq 1 ]; then
  command -v curl >/dev/null 2>&1 || fail "--only-server 需要 curl（用于就绪检查），装好后重跑"
  [ -f "$SERVER_ENV_FILE" ] ||
    fail "--only-server 需要 ${SERVER_ENV_FILE}：写入 BEECODEAI_SERVER_DATABASE_URL、BEECODEAI_SERVER_MEILISEARCH_URL、BEECODEAI_SERVER_MEILISEARCH_API_KEY 后重跑"
  for key in BEECODEAI_SERVER_DATABASE_URL BEECODEAI_SERVER_MEILISEARCH_URL BEECODEAI_SERVER_MEILISEARCH_API_KEY; do
    [ -n "$(env_get "$SERVER_ENV_FILE" "$key")" ] || fail "--only-server 需要 ${SERVER_ENV_FILE} 里的 ${key}；补上后重跑"
  done
  chmod 600 "$SERVER_ENV_FILE" 2>/dev/null || true
  EXTERNAL_NETWORK=$(env_get "$CONFIG_FILE" EXTERNAL_NETWORK)
  if [ -n "$EXTERNAL_NETWORK" ] && ! docker_ network inspect "$EXTERNAL_NETWORK" >/dev/null 2>&1; then
    fail "Docker 网络 $EXTERNAL_NETWORK 不存在：检查 config/deploy.env 的 EXTERNAL_NETWORK"
  fi
fi

OLD_DEPLOYMENT=$(env_get "$CONFIG_FILE" DEPLOYMENT)
if [ -n "$OLD_DEPLOYMENT" ] && [ "$OLD_DEPLOYMENT" != "$DEPLOYMENT" ]; then
  fail "配置属于另一个部署代号（${OLD_DEPLOYMENT}），请换一个 --deployment"
fi

PORT=$(env_get "$CONFIG_FILE" PORT)
[ -n "$PORT" ] || PORT=9630
OLD_PORT=$PORT
[ -n "$PORT_ARG" ] && PORT=$PORT_ARG
case "$PORT" in
  ""|*[!0-9]*) fail "非法的端口：$PORT" ;;
esac
[ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || fail "端口超出范围：$PORT"

PUBLIC_URL=$(env_get "$CONFIG_FILE" PUBLIC_URL)
# 地址是不是自动探测来的：0=用户显式指定，1=自动（换端口时可以跟着变）
PUBLIC_URL_AUTO=1
[ "$(env_get "$CONFIG_FILE" PUBLIC_URL_AUTO)" = "0" ] && PUBLIC_URL_AUTO=0
PUBLIC_URL_FALLBACK=0
if [ -n "$PUBLIC_URL_ARG" ]; then
  PUBLIC_URL=$PUBLIC_URL_ARG
  PUBLIC_URL_AUTO=0
elif [ -z "$PUBLIC_URL" ]; then
  : # 下面探测
elif [ "$PORT" != "$OLD_PORT" ] && [ "$PUBLIC_URL_AUTO" = "1" ]; then
  PUBLIC_URL="" # 端口变了、地址是自动探测的：按新端口重建
elif [ "$PORT" != "$OLD_PORT" ]; then
  warn "端口改成 $PORT 了，但访问地址是你显式指定的 ${PUBLIC_URL}，安装器不会自动改；要一起改就加 --public-url"
fi
if [ -z "$PUBLIC_URL" ]; then
  HOST=$(detect_public_host)
  if [ -n "$HOST" ]; then
    PUBLIC_URL="http://$HOST:$PORT"
  else
    PUBLIC_URL="http://localhost:$PORT"
    PUBLIC_URL_FALLBACK=1
  fi
fi
case "$PUBLIC_URL" in
  http://*|https://*) ;;
  *) fail "非法的访问地址：${PUBLIC_URL}（要以 http:// 或 https:// 开头）" ;;
esac
PUBLIC_URL=${PUBLIC_URL%/}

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
    "DB_PASSWORD=$DB_PASSWORD" \
    "SECRET_KEY=$SECRET_KEY" \
    "MEILI_MASTER_KEY=$MEILI_MASTER_KEY" \
    "BOOTSTRAP_CODE=$BOOTSTRAP_CODE" \
    "SERVER_BUILD_ID=$BUILD_ID"
fi

# ---- 离线镜像还是在线拉取 ---------------------------------------------------

SCRIPT_DIR=$(cd -- "$(dirname -- "$0")" && pwd -P)
IMAGES_DIR="$SCRIPT_DIR/images/$IMAGE_ARCH"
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

# ---- compose ----------------------------------------------------------------

# 两种装法共用一份模板：只差「依赖服务 / 依赖卷与网络 / server 的 env_file 与连接变量」三块。
PG_VOL=$(printf 'beecodeai-%s_postgres-data' "$DEPLOYMENT")
MEILI_VOL=$(printf 'beecodeai-%s_meilisearch-data' "$DEPLOYMENT")
SERVER_ENV_FILE_BLOCK=""
SERVER_DB_ENV=""
SERVER_MEILI_ENV=""
SERVER_NETWORKS_BLOCK=""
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
    restart: unless-stopped
    environment:
      POSTGRES_USER: beecodeai
      POSTGRES_PASSWORD: $DB_PASSWORD
      POSTGRES_DB: beecodeai
    volumes:
      - postgres-data:/var/lib/postgresql/data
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
    restart: unless-stopped
    environment:
      MEILI_ENV: production
      MEILI_MASTER_KEY: $MEILI_MASTER_KEY
      # 数据目录跨版本必须显式升级；已是当前版本时为空操作。
      MEILI_UPGRADE_DB: "true"
      # 每个索引线程固定预留 150 MiB；线程数由内存上限和核数共同决定。
      MEILI_MAX_INDEXING_THREADS: "$MEILI_THREADS"
    # 与 memory 上限相等 = 禁用 swap（换出索引缓冲会让重建慢一个数量级）。
    memswap_limit: "$MEILI_MEM"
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
    restart: unless-stopped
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
    ports:
      - "$PORT:9630"
$SERVER_ENV_FILE_BLOCK    environment:
      BEECODEAI_SERVER_PUBLIC_URL: $PUBLIC_URL
      BEECODEAI_SERVER_INTERNAL_URL: $PUBLIC_URL
      BEECODEAI_SERVER_ATTACHMENT_DIR: /var/lib/beecodeai-server/attachments
      BEECODEAI_SERVER_DEPLOYMENT: $DEPLOYMENT
      BEECODEAI_SERVER_BOOTSTRAP_CODE: $BOOTSTRAP_CODE
$SERVER_DB_ENV      BEECODEAI_SERVER_SECRET_KEY: $SECRET_KEY
$SERVER_MEILI_ENV    volumes:
      - attachments:/var/lib/beecodeai-server/attachments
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

# ---- 镜像：离线 load / 在线 pull --------------------------------------------

ensure_image() {
  local image="$1" archive_glob="$2" label="$3" archive
  if docker_ image inspect "$image" >/dev/null 2>&1; then
    return 0
  fi
  if [ "$OFFLINE" -eq 1 ]; then
    log "导入 ${label} 镜像…"
    archive=$(ls "$IMAGES_DIR"/$archive_glob 2>/dev/null | sed -n '1p')
    [ -n "$archive" ] || fail "离线包缺少 $label 的镜像归档（$IMAGES_DIR/${archive_glob}）"
    docker_ load -i "$archive" >/dev/null || fail "导入 $label 镜像失败：$archive"
    docker_ image inspect "$image" >/dev/null 2>&1 || fail "$label 镜像导入后仍不可用"
  else
    log "拉取 ${label} 镜像…"
    docker_ pull "$image" >/dev/null || fail "拉取 $label 镜像失败（${image}）"
  fi
}

log "准备镜像…"
if [ "$ONLY_SERVER" -eq 0 ]; then
  ensure_image "$POSTGRES_REF" "postgres-*.docker" "PostgreSQL"
  ensure_image "$MEILISEARCH_REF" "meilisearch-*.docker" "Meilisearch"
fi
ensure_image "$SERVER_REF" "beecodeai-server.docker" "Server"

# ---- 起服务 -----------------------------------------------------------------

wait_ready() {
  local name="$1" timeout="${2:-240}" elapsed=0 status
  while [ "$elapsed" -lt "$timeout" ]; do
    status=$(docker_ inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$name" 2>/dev/null || printf '')
    case "$status" in
      healthy|running) return 0 ;;
      unhealthy|exited|dead) break ;;
    esac
    sleep 2
    elapsed=$((elapsed + 2))
  done
  printf '安装失败：%s 没有正常启动\n' "$name" >&2
  docker_ logs --tail 60 "$name" >&2 2>/dev/null || true
  return 1
}

if [ "$ONLY_SERVER" -eq 0 ]; then
  log "启动 PostgreSQL…"
  docker_ compose -f "$COMPOSE_FILE" -p "beecodeai-$DEPLOYMENT" up -d --remove-orphans postgres >/dev/null || fail "启动 PostgreSQL 失败"
  wait_ready "beecodeai-postgres-$DEPLOYMENT" 180 || exit 1
  log "PostgreSQL 就绪"

  log "启动 Meilisearch…"
  docker_ compose -f "$COMPOSE_FILE" -p "beecodeai-$DEPLOYMENT" up -d --remove-orphans meilisearch >/dev/null || fail "启动 Meilisearch 失败"
  wait_ready "beecodeai-meilisearch-$DEPLOYMENT" 180 || exit 1
  log "Meilisearch 就绪"
fi

log "启动 BeeCodeAI Server…"
docker_ compose -f "$COMPOSE_FILE" -p "beecodeai-$DEPLOYMENT" up -d --remove-orphans server >/dev/null || fail "启动 Server 失败"
wait_ready "beecodeai-server-$DEPLOYMENT" 300 || exit 1
log "BeeCodeAI Server 就绪"

# --only-server 的外部依赖是唯一的失败源。镜像自带的 HEALTHCHECK 只保证 ready / buildId，
# 它明确接受 search.state=unavailable，所以 Meili 连不上时容器照样 healthy——这里补一次显式检查。
wait_external_deps() {
  local timeout=120 elapsed=0 body=""
  while [ "$elapsed" -lt "$timeout" ]; do
    body=$(curl -fsS --max-time 5 -X POST -H 'content-type: application/json' --data '{}' \
      "http://127.0.0.1:$PORT/api/server/health" 2>/dev/null || true)
    case "$body" in
      *'"ready":true'*)
        case "$body" in
          *'"state":"unavailable"'*) : ;; # 搜索连不上：继续等
          *) return 0 ;;
        esac
        ;;
    esac
    sleep 2
    elapsed=$((elapsed + 2))
  done
  printf '安装失败：服务端 %s 秒内没有就绪（数据库或搜索连不上）\n' "$timeout" >&2
  docker_ logs --tail 60 "beecodeai-server-$DEPLOYMENT" >&2 2>/dev/null || true
  return 1
}

if [ "$ONLY_SERVER" -eq 1 ]; then
  wait_external_deps || exit 1
  log "外部 PostgreSQL / Meilisearch 连接正常"
fi

# ---- 本机守护进程 -----------------------------------------------------------

DAEMON_STATUS=""
DAEMON_HINT="修好后重跑本命令即可补装"
DAEMON_LOG=""
DAEMON_FATAL=0
if [ "$OS" = "Darwin" ]; then
  DAEMON_SERVICE_LOG="$HOME/.beecodeai-$DEPLOYMENT/logs/"
else
  DAEMON_SERVICE_LOG="sudo journalctl -u beecodeai-daemon-$DEPLOYMENT -n 100"
fi
DAEMON_SERVER_LOG="docker logs beecodeai-server-$DEPLOYMENT --tail 100"
if [ "$DOCKER_SUDO" -eq 1 ]; then
  DAEMON_SERVER_LOG="sudo $DAEMON_SERVER_LOG"
fi

daemon_config_file() { printf '%s' "$HOME/.beecodeai-$DEPLOYMENT/daemon-config.json"; }

daemon_config_server_url() {
  sed -n 's/.*"serverUrl":"\([^"]*\)".*/\1/p' "$(daemon_config_file)" 2>/dev/null | sed -n '1p'
}

daemon_service_active() {
  if [ "$OS" = "Darwin" ]; then
    launchctl print "system/com.beecodeai.daemon.$DEPLOYMENT" >/dev/null 2>&1
  else
    systemctl is-active --quiet "beecodeai-daemon-$DEPLOYMENT" 2>/dev/null
  fi
}

# 0=已认领，1=未认领，2=读不到
server_initialized() {
  local body
  body=$(curl -fsS --max-time 10 -X POST -H 'content-type: application/json' \
    --data '{}' "$PUBLIC_URL/api/server/health" 2>/dev/null) || return 2
  case "$body" in
    *'"initialized":true'*) return 0 ;;
    *'"initialized":false'*) return 1 ;;
  esac
  return 2
}

# 0=成功（stdout 是安装配置），2=已认领，1=其它失败
fetch_daemon_config() {
  local response code body config
  response=$(curl -sS --max-time 30 -X POST -H 'content-type: application/json' \
    --data "{\"bootstrapCode\":\"${BOOTSTRAP_CODE}\"}" -w '\n%{http_code}' \
    "$PUBLIC_URL/api/bootstrap/daemonInstallConfig" 2>/dev/null) || return 1
  code=${response##*$'\n'}
  body=${response%$'\n'*}
  case "$code" in
    200) ;;
    409) return 2 ;;
    *) return 1 ;;
  esac
  config=$(printf '%s' "$body" | sed -n 's/.*"daemonInstallConfig":"\([A-Za-z0-9_-]*\)".*/\1/p')
  [ -n "$config" ] || return 1
  printf '%s' "$config"
}

# $1 = 安装配置；空 = 用本机已有配置重装
install_daemon_bootstrap() {
  local config="${1:-}" dir rc=0 response code body
  dir=$(mktemp -d "${TMPDIR:-/tmp}/beecodeai-daemon.XXXXXX") || return 1
  response=$(curl -sS --max-time 120 -w '\n%{http_code}' "$PUBLIC_URL/install.sh" 2>/dev/null) || {
    printf '安装失败：无法下载 %s/install.sh（检查地址与网络）\n' "$PUBLIC_URL" >&2
    rm -rf "$dir"
    return 1
  }
  code=${response##*$'\n'}
  body=${response%$'\n'*}
  if [ "$code" != "200" ]; then
    printf '安装失败：下载引导脚本返回 HTTP %s：%s\n' "$code" "$body" >&2
    rm -rf "$dir"
    return 1
  fi
  printf '%s' "$body" >"$dir/install.sh"
  if [ -n "$config" ]; then
    bash "$dir/install.sh" --config "$config" || rc=$?
  else
    bash "$dir/install.sh" || rc=$?
  fi
  rm -rf "$dir"
  return "$rc"
}

install_local_daemon() {
  if ! command -v curl >/dev/null 2>&1; then
    DAEMON_STATUS="本机没有 curl"
    DAEMON_HINT="装好 curl 后重跑本命令"
    return 1
  fi
  if [ "$OS" = "Darwin" ]; then
    if ! command -v launchctl >/dev/null 2>&1; then
      DAEMON_STATUS="本机没有 launchctl"
      DAEMON_HINT="换一台 macOS 机器，或加 --no-daemon（只跳过守护进程）"
      return 1
    fi
  elif [ ! -d /run/systemd/system ]; then
    DAEMON_STATUS="本机没有 systemd，装不了守护进程"
    DAEMON_HINT="开启 systemd 后重跑，或加 --no-daemon（只跳过守护进程）"
    return 1
  fi

  local state=0 config="" code=0
  server_initialized || state=$?
  case "$state" in
    0|1) ;;
    *)
      DAEMON_STATUS="读取服务端状态失败（服务端容器已启动，但 $PUBLIC_URL 访问不到）"
      DAEMON_HINT="检查 --public-url 和服务端日志后重跑本命令"
      DAEMON_LOG="$DAEMON_SERVER_LOG"
      DAEMON_FATAL=1
      return 1
      ;;
  esac

  if [ "$state" -eq 1 ]; then
    config=$(fetch_daemon_config) || code=$?
    if [ "$code" -eq 2 ]; then
      # 刚刚被认领：接口已关闭，按已认领处理
      state=0
      config=""
    elif [ "$code" -ne 0 ]; then
      DAEMON_STATUS="获取守护进程安装配置失败"
      DAEMON_HINT="检查登录码和服务端日志后重跑本命令"
      DAEMON_LOG="$DAEMON_SERVER_LOG"
      return 1
    fi
  fi

  if [ "$state" -eq 1 ]; then
    log "安装本机守护进程（需下载约 100–120MB，注册服务需要 sudo）…"
    install_daemon_bootstrap "$config" || {
      DAEMON_STATUS="安装失败"
      DAEMON_LOG="$DAEMON_SERVICE_LOG"
      return 1
    }
  elif [ -f "$(daemon_config_file)" ]; then
    local configured_url=""
    configured_url=$(daemon_config_server_url)
    if [ -n "$configured_url" ] && [ "$configured_url" != "$PUBLIC_URL" ]; then
      DAEMON_STATUS="配置的服务器地址是 ${configured_url}，与本次 $PUBLIC_URL 不一致"
      DAEMON_HINT="登录后到「电脑」页重新安装这台机器（重跑本命令不会改地址）"
      return 1
    fi
    log "重装本机守护进程（需下载约 100–120MB，注册服务需要 sudo）…"
    install_daemon_bootstrap "" || {
      DAEMON_STATUS="重装失败"
      DAEMON_LOG="$DAEMON_SERVICE_LOG"
      return 1
    }
  else
    # 已认领、本机从没装过：可能是云主机这类本来就不该有守护进程的部署，
    # 服务端升级成功，这里只报告状态、不算失败。
    DAEMON_STATUS="未安装（需要在「电脑」页添加这台机器）"
    DAEMON_HINT=""
    return 0
  fi

  if daemon_service_active; then
    DAEMON_STATUS="已安装并运行"
    return 0
  fi
  DAEMON_STATUS="已安装，但服务没有运行"
  DAEMON_LOG="$DAEMON_SERVICE_LOG"
  return 1
}

DAEMON_OK=1
if [ "$INSTALL_DAEMON" -eq 1 ]; then
  install_local_daemon || DAEMON_OK=0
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
  log "安装完成"
fi
log ""
log "  访问地址  $PUBLIC_URL"
log "  登录码    ${BOOTSTRAP_CODE}（仅在还没有设置管理员密码时有效）"
if [ "$INSTALL_DAEMON" -eq 1 ]; then
  log "  守护进程  $DAEMON_STATUS"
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
    exit 1
  fi
  exit 2
fi
log ""

