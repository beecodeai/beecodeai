#!/usr/bin/env bash
# 容器引擎安装：发行版识别、docker-ce 仓库、apt/rpm 安装、Compose 插件、启服务。

# ---- 包管理器：锁冲突有界重试 + 失败归因 ------------------------------------

PKG_LOG=""

# 有别的包管理器在跑时不要启动：dnf5 的 exit_on_lock 不覆盖 metadata 锁，直接跑会一直等。
pkg_busy() {
  pgrep -x dnf >/dev/null 2>&1 || pgrep -x dnf5 >/dev/null 2>&1 || pgrep -x yum >/dev/null 2>&1 ||
    pgrep -x apt-get >/dev/null 2>&1 || pgrep -x dpkg >/dev/null 2>&1 || pgrep -x rpm >/dev/null 2>&1
}

# 真实文案（LC_ALL=C）：yum「Another app is currently holding the yum lock; exiting as configured by
# exit_on_lock」、dnf4「metadata already locked by 1234」、apt「Could not get lock ...」。
pkg_lock_hit() {
  grep -Eqi 'yum lock|already locked by|another copy is running|could not get lock|unable to acquire the dpkg (frontend )?lock|another package manager is running|is another process using it|failed to obtain the lock|transaction lock' "$PKG_LOG" 2>/dev/null
}

# 跑包管理器命令：输出照常打到 stderr，同时留一份给归因；被占用时最多等约 40 秒。
pkg_run() {
  local attempt=0
  [ -n "$PKG_LOG" ] || PKG_LOG=$(mktemp "${TMPDIR:-/tmp}/beecodeai-pkg.XXXXXX")
  while :; do
    if pkg_busy; then
      # 记一行自己的说明，pkg_fail 据此给锁提示（不冒充包管理器的输出）。
      printf '%s\n' "another package manager is running" >"$PKG_LOG"
      attempt=$((attempt + 1))
      [ "$attempt" -le 2 ] || return 1
    else
      # 子 shell 里显式开 pipefail：tee 的退出码会盖住命令本身，不能靠调用方的 shell 选项。
      if ( set -o pipefail; "$@" 2>&1 | tee "$PKG_LOG" >&2 ); then return 0; fi
      attempt=$((attempt + 1))
      if [ "$attempt" -gt 2 ] || ! pkg_lock_hit; then return 1; fi
    fi
    warn "包管理器被占用，20 秒后重试（${attempt}/2）"
    sleep 20
  done
}

# 包管理器失败：真实输出已经原样打印过，这里只按已知原因换错误码与一句可执行的话。
pkg_fail() { # $1=默认错误码 $2=动作名
  local tail3
  tail3=$(tail -n 3 "$PKG_LOG" 2>/dev/null | tr '\n' ' ')
  if pkg_lock_hit; then
    fail docker.install_failed "包管理器被占用（等锁超时）。请等系统更新结束后重跑"
  fi
  # 只有 podman-docker 提供 docker 的冲突才给这条命令；其它包冲突保留真实输出。
  if grep -Eqi 'conflicts with .*provided by podman-docker' "$PKG_LOG" 2>/dev/null; then
    fail docker.install_failed "docker-ce 与已装的 podman-docker 冲突：先 sudo dnf remove -y podman-docker 再重跑（安装器不会自动卸载它）"
  fi
  if grep -Eqi 'cannot download|could not resolve|temporary failure|connection refused|timed out|timeout was reached' "$PKG_LOG" 2>/dev/null; then
    fail docker.repo_unreachable "$2 失败（网络或镜像不可达）：${tail3}"
  fi
  fail "$1" "$2 失败：${tail3}"
}

# ---- 发行版识别 -------------------------------------------------------------

# docker-ce 仓库映射：输出 "<base> <major>"，不认识的发行版输出空。
# 参数：ID VERSION_ID PLATFORM_ID ID_LIKE；el 大版本优先取 PLATFORM_ID（platform:el8/al8/an8）。
docker_ce_repo_base() {
  local id ver platform idlike el
  id=$(printf '%s' "${1:-}" | tr 'A-Z' 'a-z')
  ver=${2:-}
  platform=${3:-}
  idlike=$(printf '%s' "${4:-}" | tr 'A-Z' 'a-z')
  el=$(printf '%s' "$platform" | sed -n 's/^platform:[a-z]*\([0-9][0-9]*\)$/\1/p')
  [ -n "$el" ] || el=${ver%%.*}
  case "$id" in
    fedora)
      case "$ver" in ""|*[!0-9.]*) return 0 ;; esac
      printf 'fedora %s' "${ver%%.*}"
      return 0
      ;;
    centos|rocky|almalinux|ol|alinux|tencentos|rhel) ;;
    *)
      # 派生版只按 ID_LIKE 认 rhel/centos 系；Fedora 衍生版不套这条路，避免拿 41 去拼 centos/41。
      case "$idlike" in
        *rhel*|*centos*) ;;
        *) return 0 ;;
      esac
      ;;
  esac
  case "$el" in 7|8|9|10) ;; *) return 0 ;; esac
  # Docker 没有发布 rhel/7 仓库（上游也 404）；不要把 CentOS 7 的包当成 RHEL 7 的已验证支持。
  if [ "$id" = "rhel" ] && [ "$el" = "7" ]; then return 0; fi
  if [ "$id" = "rhel" ]; then printf 'rhel %s' "$el"; else printf 'centos %s' "$el"; fi
}

# 自动安装不支持时的统一出口：plugin 模式只缺 Compose 插件，别把话说成没有 Docker。
unsupported_autoinstall() { # $1=mode $2=id $3=version
  if [ "${1:-}" = "plugin" ]; then
    fail docker.compose_missing "Docker 在运行，但缺 Compose v2 插件，当前发行版不支持自动补装。请先装好 docker-compose-plugin 后重跑"
  fi
  local hint=""
  command -v podman >/dev/null 2>&1 && hint="；这台机器已有 podman，装好 podman-compose 后重跑也能用"
  fail docker.autoinstall_unsupported "没有检测到 Docker，也不支持在当前发行版（${2:-?} ${3:-}）上自动安装。请按 https://docs.docker.com/engine/install/ 装好 Docker Engine + Compose v2 后重跑这条命令${hint}"
}

# ---- 安装入口 ---------------------------------------------------------------

install_docker() {
  if [ "$OS" = "Darwin" ]; then
    fail docker.unsupported_platform "macOS 不支持自动装 Docker，请先装 Docker Desktop 或 OrbStack 再重跑"
  fi
  if [ "$DOCKER_SHELL" -eq 1 ]; then
    fail docker.autoinstall_unsupported "docker 命令由 podman 提供（podman-docker 壳）。要装 Docker 请先手动卸载 podman-docker（sudo dnf remove -y podman-docker）再重跑，安装器不会自动卸它；继续用 podman 请先装好 compose provider"
  fi
  if [ "$ENGINE" = "podman" ]; then
    # 只有装了 provider 才会走到这里（引擎已被 podman 占用）：不换引擎，直接给出提示。
    fail docker.compose_missing "检测到的是 podman，但 podman compose 不可用（版本太旧或缺少 compose provider）。请执行 sudo dnf update -y podman && sudo dnf install -y podman-compose 后重跑（TencentOS 3 先 sudo dnf install -y epel-release）"
  fi
  if [ -n "$SUDO" ]; then command -v sudo >/dev/null 2>&1 || fail docker.sudo_missing "装 Docker 需要 sudo，但系统里没有 sudo"; fi
  if command -v apt-get >/dev/null 2>&1 && [ -r /etc/os-release ]; then
    install_docker_apt
  elif command -v dnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1; then
    install_docker_rpm
  else
    fail docker.missing "没有检测到 Docker。请先自己装好 Docker Engine + Compose v2，再重跑这条命令"
  fi
  if docker_user_ok; then
    DOCKER_SUDO=0
  elif sudo_docker_ok; then
    DOCKER_SUDO=1
    warn_engine_sudo
  else
    fail docker.not_running "Docker 装完了但起不来，请检查 docker 服务后重跑"
  fi
  ENGINE=docker
  ENGINE_BIN=docker
}

# Docker 在跑但缺 Compose 插件：尽力补装（只装插件）。失败不单独上报、不中断流程，
# 由调用方给最终提示；子 shell 里把 fail 改成直接退出，避免补装失败被当成整次安装失败。
ensure_compose_plugin() {
  if command -v apt-get >/dev/null 2>&1 && [ -r /etc/os-release ]; then
    ( fail() { exit 1; }; install_docker_apt plugin )
  elif command -v dnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1; then
    ( fail() { exit 1; }; install_docker_rpm plugin )
  else
    return 1
  fi
}

# ---- 临时补充源：只对本次命令生效，不改用户配置 ---------------------------------

APT_TMP_SOURCE=""
DNF_TMP_REPODIR=""
# 本次运行独有的 apt 请求标记：只用来定位自己启动的 apt-get，避免按 "apt-get update" 全局匹配。
APT_UA_MARKER="beecodeai-installer-$$"

# 只终止本次运行启动的 apt-get：按标记匹配，并锚定命令行开头，避免误杀用户/系统的更新进程。
kill_apt_update() {
  local pid
  for pid in $(pgrep -f "^(/usr/bin/)?apt-get .*${APT_UA_MARKER}" 2>/dev/null || true); do
    $SUDO kill "$pid" 2>/dev/null || true
  done
}

cleanup_temp_sources() {
  [ -n "${APT_TMP_SOURCE:-}" ] && rm -f "$APT_TMP_SOURCE" 2>/dev/null
  [ -n "${DNF_TMP_REPODIR:-}" ] && rm -rf "$DNF_TMP_REPODIR" 2>/dev/null
  [ -n "${PKG_LOG:-}" ] && rm -f "$PKG_LOG" 2>/dev/null
  APT_TMP_SOURCE=""
  DNF_TMP_REPODIR=""
}

# 生成 apt 临时源文件：$1=发行版id $2=codename $3=是否带 docker 源 $4=docker keyring
apt_temp_source() {
  local id="$1" codename="$2" with_docker="$3" keyring="$4" file="${5:-}" ubuntu_base
  [ -n "$file" ] || file=$(mktemp "${TMPDIR:-/tmp}/beecodeai-apt.XXXXXX")
  case "$id" in
    ubuntu)
      # Ubuntu 的 arm64/armhf 等架构在 ports 仓库；/ubuntu 只有 amd64 的包索引。
      ubuntu_base=https://mirrors.aliyun.com/ubuntu
      if [ "$(dpkg --print-architecture)" != "amd64" ]; then
        ubuntu_base=https://mirrors.aliyun.com/ubuntu-ports
      fi
      printf "deb %s %s main universe\n" "$ubuntu_base" "$codename" >"$file"
      printf "deb %s %s-updates main universe\n" "$ubuntu_base" "$codename" >>"$file"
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
    $SUDO env LC_ALL=C DEBIAN_FRONTEND=noninteractive apt-get "$@" $err_mode \
      -o "Dir::Etc::sourcelist=$APT_TMP_SOURCE" -o Dir::Etc::sourceparts=- \
      -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20 -o Acquire::Retries=1
  else
    $SUDO env LC_ALL=C DEBIAN_FRONTEND=noninteractive apt-get "$@" $err_mode \
      -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20 -o Acquire::Retries=1
  fi
}

install_docker_apt() {
  local mode=${1:-} id="" codename="" mirror key pkgs action
  if [ -r /etc/os-release ]; then
    # shellcheck disable=SC1091
    . /etc/os-release
    id=${ID:-}
    codename=${VERSION_CODENAME:-}
    if [ -z "$codename" ] && [ -n "${UBUNTU_CODENAME:-}" ]; then codename=$UBUNTU_CODENAME; fi
  fi
  case "$id" in
    ubuntu|debian) ;;
    *) unsupported_autoinstall "$mode" "${id:-linux}" "${VERSION_ID:-}" ;;
  esac
  [ -n "$codename" ] || unsupported_autoinstall "$mode" "$id" "${VERSION_ID:-}"
  mirror="https://mirrors.aliyun.com/docker-ce/linux/${id}"

  # 1) 先用用户自己的源，45 秒总时长上限；慢或卡住就切阿里云临时补充源。
  #    撞锁不是源慢：走 pkg_run 有界重试，等不到锁就按锁冲突收口，不切镜像。
  log "更新软件源索引…"
  if ! pkg_run timeout -k 5 45 $SUDO env LC_ALL=C DEBIAN_FRONTEND=noninteractive apt-get update -qq \
    -o APT::Update::Error-Mode=any \
    -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20 -o Acquire::Retries=1 \
    -o Acquire::http::User-Agent="$APT_UA_MARKER"; then
    # timeout 自己被终止时 sudo 可能留下 apt-get 子进程，会占着 dpkg 锁；只终止本次运行自己的 apt-get。
    kill_apt_update
    if pkg_lock_hit; then pkg_fail docker.install_failed "更新系统软件源索引"; fi
    sleep 1
    log "提示：系统软件源较慢，改用备用镜像…"
    # 阿里云是硬依赖（docker-ce 只有它有），这条不通就直接失败，不再回退用户源
    APT_TMP_SOURCE=$(apt_temp_source "$id" "$codename" 0 "")
    pkg_run apt_run update -qq || pkg_fail docker.repo_unreachable "更新阿里云镜像（系统软件源）"
  fi

  # 2) 前置包
  pkg_run apt_run install -y -qq ca-certificates curl gnupg || pkg_fail docker.deps_failed "安装 ca-certificates / curl / gnupg"

  # 3) docker key → keyring（签名校验不关）
  key=$(mktemp)
  curl -fsSL --connect-timeout 10 --max-time 60 "${mirror}/gpg" -o "$key" || { rm -f "$key"; fail docker.repo_key_failed "下载 docker-ce GPG key 失败（阿里云镜像不可达？）。请检查网络后重跑"; }
  $SUDO install -m 0755 -d /etc/apt/keyrings
  $SUDO gpg --dearmor --yes -o /etc/apt/keyrings/docker.gpg "$key" 2>/dev/null || $SUDO gpg --dearmor -o /etc/apt/keyrings/docker.gpg "$key"
  rm -f "$key"
  $SUDO chmod a+r /etc/apt/keyrings/docker.gpg

  # 4) 持久 docker 源（供以后 apt upgrade 更新 docker）
  printf "deb [arch=%s signed-by=/etc/apt/keyrings/docker.gpg] %s %s stable\n" \
    "$(dpkg --print-architecture)" "$mirror" "$codename" | $SUDO tee /etc/apt/sources.list.d/docker.list >/dev/null

  # 5) 若正在用备用源，把 docker 源也加进临时文件（校验收紧，仍带 signed-by）
  if [ -n "${APT_TMP_SOURCE:-}" ]; then
    apt_temp_source "$id" "$codename" 1 /etc/apt/keyrings/docker.gpg "$APT_TMP_SOURCE" >/dev/null
  fi
  pkg_run apt_run update -qq || pkg_fail docker.repo_unreachable "更新 docker-ce 源索引"

  pkgs="docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin"
  action="安装 docker-ce"
  if [ "$mode" = "plugin" ]; then
    pkgs="docker-compose-plugin"
    action="补装 Compose 插件"
    log "补装 Compose v2 插件（${id} / ${codename}）…"
  else
    log "安装 Docker（${id} / ${codename}）…"
  fi
  pkg_run apt_run install -y -qq $pkgs || pkg_fail docker.install_failed "$action"
  cleanup_temp_sources
  [ "$mode" = "plugin" ] || start_docker_service || true
}

install_docker_rpm() {
  local mode=${1:-} id="" ver="" platform="" idlike="" resolved="" base="" major="" repo pm gpgkey pkgs action
  local distro_url="" appstream_url="" extras_url="" mc_out="" mc_rc=0
  if [ -r /etc/os-release ]; then
    # shellcheck disable=SC1091
    . /etc/os-release
    id=${ID:-}
    ver=${VERSION_ID:-}
    platform=${PLATFORM_ID:-}
    idlike=${ID_LIKE:-}
  fi
  resolved=$(docker_ce_repo_base "$id" "$ver" "$platform" "$idlike")
  base=${resolved%% *}
  major=${resolved##* }
  if [ -z "$resolved" ] || [ -z "$base" ] || [ -z "$major" ]; then
    unsupported_autoinstall "$mode" "$id" "$ver"
  fi
  repo="https://mirrors.aliyun.com/docker-ce/linux/${base}/${major}/$(uname -m)/stable"

  # 备用镜像的发行版仓库路径：只有 centos 7 需要三仓库（container-selinux 在 extras），
  # 8/9/10 走 stream，rocky/alma 走各自仓库；别的发行版没有可用的阿里云镜像。
  case "$id" in
    centos)
      if [ "$major" = "7" ]; then
        distro_url="https://mirrors.aliyun.com/centos/7/os/$(uname -m)/"
        appstream_url="https://mirrors.aliyun.com/centos/7/updates/$(uname -m)/"
        extras_url="https://mirrors.aliyun.com/centos/7/extras/$(uname -m)/"
      else
        distro_url="https://mirrors.aliyun.com/centos-stream/${major}-stream/BaseOS/$(uname -m)/os/"
        appstream_url="https://mirrors.aliyun.com/centos-stream/${major}-stream/AppStream/$(uname -m)/os/"
      fi
      ;;
    rocky)
      distro_url="https://mirrors.aliyun.com/rockylinux/${major}/BaseOS/$(uname -m)/os/"
      appstream_url="https://mirrors.aliyun.com/rockylinux/${major}/AppStream/$(uname -m)/os/"
      ;;
    almalinux)
      distro_url="https://mirrors.aliyun.com/almalinux/${major}/BaseOS/$(uname -m)/os/"
      appstream_url="https://mirrors.aliyun.com/almalinux/${major}/AppStream/$(uname -m)/os/"
      ;;
  esac

  case "$id" in
    centos)
      if [ "$major" = "7" ]; then gpgkey="file:///etc/pki/rpm-gpg/RPM-GPG-KEY-CentOS-7"; else gpgkey="file:///etc/pki/rpm-gpg/RPM-GPG-KEY-centosofficial"; fi
      ;;
    rocky) gpgkey="file:///etc/pki/rpm-gpg/RPM-GPG-KEY-rocky" ;;
    almalinux) gpgkey="file:///etc/pki/rpm-gpg/RPM-GPG-KEY-AlmaLinux" ;;
    *) gpgkey="file:///etc/pki/rpm-gpg/RPM-GPG-KEY-centosofficial" ;;
  esac

  if command -v dnf >/dev/null 2>&1; then pm=dnf; else pm=yum; fi

  [ -z "$SUDO" ] || $SUDO -v 2>/dev/null || true
  # 1) 用户自己的源，45 秒总时长上限；先看有没有别的包管理器在跑（dnf5 会一直等锁）
  log "更新软件源索引…"
  pkg_busy && fail docker.install_failed "系统包管理器被占用（有 dnf/yum/apt 在运行）。等系统更新结束后重跑"
  mc_out=""
  mc_rc=0
  mc_out=$(timeout -k 5 45 $SUDO env LC_ALL=C "$pm" --setopt=exit_on_lock=1 makecache -q \
    --setopt=timeout=20 --setopt=retries=1 2>&1) || mc_rc=$?
  if [ "$mc_rc" -ne 0 ]; then
    # 锁冲突不是源慢：直接给可执行提示，不要退化成「改用备用镜像」。
    if printf '%s' "$mc_out" | grep -Eqi 'yum lock|already locked by|another copy is running|failed to obtain the lock'; then
      fail docker.install_failed "系统包管理器被占用（等锁超时）。请等系统更新结束后重跑"
    fi
    if [ -n "$mc_out" ]; then printf '%s\n' "$mc_out" >&2; fi
    if [ -z "$distro_url" ]; then
      # 没有可换的发行版镜像（如 Fedora）：不阻断，继续用现有源装；装不动时 pkg_fail 给真实原因。
      log "提示：系统软件源较慢，继续用现有源安装…"
    else
      log "提示：系统软件源较慢，改用备用镜像…"
      DNF_TMP_REPODIR=$(mktemp -d "${TMPDIR:-/tmp}/beecodeai-dnf.XXXXXX")
      {
        printf "[beecodeai-baseos]\nname=aliyun baseos\nbaseurl=%s\ngpgcheck=1\ngpgkey=%s\nenabled=1\n" "$distro_url" "$gpgkey"
        if [ -n "$appstream_url" ]; then
          printf "[beecodeai-appstream]\nname=aliyun appstream\nbaseurl=%s\ngpgcheck=1\ngpgkey=%s\nenabled=1\n" "$appstream_url" "$gpgkey"
        fi
        if [ -n "$extras_url" ]; then
          printf "[beecodeai-extras]\nname=aliyun extras\nbaseurl=%s\ngpgcheck=1\ngpgkey=%s\nenabled=1\n" "$extras_url" "$gpgkey"
        fi
        printf "[docker-ce-stable]\nname=docker ce aliyun\nbaseurl=%s\nenabled=1\ngpgcheck=1\ngpgkey=https://mirrors.aliyun.com/docker-ce/linux/%s/gpg\n" "$repo" "$base"
      } >"${DNF_TMP_REPODIR}/beecodeai.repo"
      mc_rc=0
      mc_out=$(timeout -k 5 45 $SUDO env LC_ALL=C "$pm" --setopt=exit_on_lock=1 --setopt=reposdir="$DNF_TMP_REPODIR" \
        --setopt=timeout=20 --setopt=retries=1 makecache -q 2>&1) || mc_rc=$?
      if [ "$mc_rc" -ne 0 ]; then
        if printf '%s' "$mc_out" | grep -Eqi 'yum lock|already locked by|another copy is running|failed to obtain the lock'; then
          fail docker.install_failed "系统包管理器被占用（等锁超时）。请等系统更新结束后重跑"
        fi
        [ -n "$mc_out" ] && printf '%s\n' "$mc_out" >&2
        fail docker.repo_unreachable "无法访问阿里云镜像（docker-ce 源），Docker 装不上。请检查网络后重跑"
      fi
    fi
  fi

  # 2) 持久 docker 源（供以后 dnf upgrade 更新 docker）
  $SUDO tee /etc/yum.repos.d/docker-ce.repo >/dev/null <<REPO
[docker-ce-stable]
name=Docker CE Stable
baseurl=${repo}
enabled=1
gpgcheck=1
gpgkey=https://mirrors.aliyun.com/docker-ce/linux/${base}/gpg
REPO

  # 3) 装
  pkgs="docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin"
  action="安装 docker-ce"
  if [ "$mode" = "plugin" ]; then
    pkgs="docker-compose-plugin"
    action="补装 Compose 插件"
    log "补装 Compose v2 插件（${id} ${major}）…"
  else
    log "安装 Docker（${id} ${major}）…"
  fi
  if [ -n "${DNF_TMP_REPODIR:-}" ]; then
    pkg_run $SUDO env LC_ALL=C "$pm" --setopt=exit_on_lock=1 --setopt=reposdir="$DNF_TMP_REPODIR" \
      --setopt=timeout=20 --setopt=retries=1 install -y $pkgs || pkg_fail docker.install_failed "$action"
  else
    pkg_run $SUDO env LC_ALL=C "$pm" --setopt=exit_on_lock=1 --setopt=timeout=20 --setopt=retries=1 \
      install -y $pkgs || pkg_fail docker.install_failed "$action"
  fi
  cleanup_temp_sources
  [ "$mode" = "plugin" ] || start_docker_service || true
}

# 是否需要在「没有 systemd 的 WSL」上裸起 dockerd。
#
# 三个条件同时成立才成立：调用方允许（只有 --run-as 准备阶段会置位，且脚本启动时
# 会归零，外部环境变量无法打开）、PID 1 不是 systemd（degraded 不算「无 systemd」）、
# 当前 Docker 确实还不可用（原有启动方式已经失败）。
bare_dockerd_needed() {
  [ "${DOCKER_BARE_START_OK:-0}" = "1" ] || return 1
  command -v dockerd >/dev/null 2>&1 || return 1
  # WSL：内核版本带 microsoft；普通 Linux 不走这条兜底。
  uname -r 2>/dev/null | grep -qi microsoft || return 1
  [ "$(ps -p 1 -o comm= 2>/dev/null | tr -d '[:space:]')" != "systemd" ] || return 1
  if [ -z "$SUDO" ]; then
    command docker info >/dev/null 2>&1 && return 1
  else
    command $SUDO -n docker info >/dev/null 2>&1 && return 1
  fi
  command -v setsid >/dev/null 2>&1 || return 1
  return 0
}

start_docker_service() {
  if command -v systemctl >/dev/null 2>&1; then
    $SUDO systemctl enable --now docker >/dev/null 2>&1 || $SUDO systemctl start docker >/dev/null 2>&1 || true
  elif command -v service >/dev/null 2>&1; then
    $SUDO service docker start >/dev/null 2>&1 || true
  fi
  # WSL 没开 systemd 时的兜底：没有 init 代管，只能自己起一个 dockerd 并脱离会话，
  # 否则安装步骤一结束就被回收。只在 --run-as 的 root 准备阶段、且 Docker 确实还不可用时触发。
  if bare_dockerd_needed; then
    if [ -z "$SUDO" ]; then
      setsid nohup dockerd >/dev/null 2>&1 </dev/null &
    else
      $SUDO setsid nohup dockerd >/dev/null 2>&1 </dev/null &
    fi
  fi
  local i
  i=0
  while [ "$i" -lt 30 ]; do
    # root 时 $SUDO 为空，直接问 docker；非 root 才谈得上 sudo -n。
    if [ -z "$SUDO" ]; then
      command docker info >/dev/null 2>&1 && return 0
    elif command $SUDO -n docker info >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
    i=$((i + 1))
  done
  # 20 秒内 sudo -n 仍不通，多半是密码缓存过期；交互终端再问一次
  if [ -t 0 ]; then
    command $SUDO docker info >/dev/null 2>&1 && return 0
  fi
  return 1
}