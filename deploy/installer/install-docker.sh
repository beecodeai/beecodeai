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
  local attempt=0 rc
  [ -n "$PKG_LOG" ] || PKG_LOG=$(mktemp "${TMPDIR:-/tmp}/beecodeai-pkg.XXXXXX")
  while :; do
    if pkg_busy; then
      # 记一行自己的说明，pkg_fail 据此给锁提示（不冒充包管理器的输出）。
      printf '%s\n' "another package manager is running" >"$PKG_LOG"
      attempt=$((attempt + 1))
      [ "$attempt" -le 2 ] || return 1
    else
      # 子 shell 里显式开 pipefail：tee 的退出码会盖住命令本身，不能靠调用方的 shell 选项。
      if ( set -o pipefail; "$@" 2>&1 | tee "$PKG_LOG" >&2 ); then return 0; else rc=$?; fi
      attempt=$((attempt + 1))
      if [ "$attempt" -gt 2 ] || ! pkg_lock_hit; then return "$rc"; fi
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
    ( trap cleanup_temp_sources EXIT; fail() { exit 1; }; install_docker_apt plugin )
  elif command -v dnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1; then
    ( fail() { exit 1; }; install_docker_rpm plugin )
  else
    return 1
  fi
}

# ---- 临时补充源：只对本次命令生效，不改用户配置 ---------------------------------

APT_TMP_SOURCE=""
APT_PARTS=""
DNF_TMP_REPODIR=""
# 本次运行独有的 apt 请求标记：只用来定位自己启动的 apt-get，避免按 "apt-get update" 全局匹配。
APT_UA_MARKER="beecodeai-installer-$$"

# 只终止本次运行启动的 apt-get：按标记匹配，并锚定命令行开头，避免误杀用户/系统的更新进程。
kill_apt_fetch() {
  local pid
  for pid in $(pgrep -f "^(/usr/bin/)?apt-get .*${APT_UA_MARKER}( |$)" 2>/dev/null || true); do
    $SUDO kill "$pid" 2>/dev/null || true
  done
}

cleanup_temp_sources() {
  [ -n "${APT_TMP_SOURCE:-}" ] && rm -f "$APT_TMP_SOURCE" 2>/dev/null
  [ -n "${APT_PARTS:-}" ] && rm -rf "$APT_PARTS" 2>/dev/null
  APT_PARTS=""
  [ -n "${DNF_TMP_REPODIR:-}" ] && rm -rf "$DNF_TMP_REPODIR" 2>/dev/null
  [ -n "${PKG_LOG:-}" ] && rm -f "$PKG_LOG" 2>/dev/null
  APT_TMP_SOURCE=""
  DNF_TMP_REPODIR=""
}

# apt_install_packages 共享 install_docker_apt 的局部变量，换源后下一阶段沿用。
apt_temp_source() {
  local base="$system_repo/$id" components=main
  if [ "$id" = ubuntu ]; then
    components="main universe"
    if [ "$(dpkg --print-architecture)" != amd64 ]; then base="$base-ports"; fi
  fi
  printf 'deb %s %s %s\ndeb %s %s-updates %s\n' "$base" "$codename" "$components" "$base" "$codename" "$components"
}

apt_docker_key() {
  curl -fsSL --connect-timeout 10 --max-time 60 "$docker_repo/docker-ce/linux/$id/gpg" -o "$APT_PARTS/key"
}

apt_docker_source() {
  printf 'deb [arch=%s signed-by=%s] %s/docker-ce/linux/%s %s stable\n' \
    "$(dpkg --print-architecture)" "$1" "$docker_repo" "$id" "$codename"
}

# 只计包内容。partial 完成后移入上级目录，不能把同一个包算两遍。
apt_archive_bytes() {
  $SUDO find "$1" -type f -name '*.deb' -printf '%s\n' | awk '{n+=$1} END {printf "%.0f", n}'
}

# 只中止仍在下载的慢站；快速下载跨过多个窗口时保留原进程。
apt_window_slow() {
  [ $(($2 - $1)) -lt 10000000 ]
}

apt_download() {
  local archives="" before after pid start
  eval "$(apt-config shell archives Dir::Cache::archives/d)"
  [ -n "$archives" ] || return 1
  before=$(apt_archive_bytes "$archives") || return 1
  "$@" &
  pid=$!
  start=$SECONDS
  while kill -0 "$pid" 2>/dev/null; do
    sleep 1
    [ $((SECONDS - start)) -ge 45 ] || continue
    after=$(apt_archive_bytes "$archives") || break
    if apt_window_slow "$before" "$after"; then
      kill_apt_fetch
      wait "$pid" && return 0
      return 124
    fi
    before=$after
    start=$SECONDS
  done
  wait "$pid"
}

apt_run() {
  local -a opts=(-o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20 -o Acquire::Retries=1)
  local -a prefix=()
  if [ -n "$APT_TMP_SOURCE" ]; then
    opts+=(-o "Dir::Etc::sourcelist=$APT_TMP_SOURCE" -o Dir::Etc::sourceparts=-)
  elif [ -n "$APT_PARTS" ]; then
    opts+=(-o "Dir::Etc::sourceparts=$APT_PARTS")
  fi
  if [ "$1" = update ]; then
    opts+=(-o APT::Update::Error-Mode=any -o APT::Get::List-Cleanup=false)
    if [ "$system_repo" != "$tencent" ]; then prefix=(timeout -k 5 45); fi
  elif [ "$2" = --download-only ] && [ "$system_repo" != "$tencent" ]; then
    prefix=(apt_download)
  fi
  "${prefix[@]}" $SUDO env LC_ALL=C DEBIAN_FRONTEND=noninteractive apt-get "$@" "${opts[@]}" \
    -o Acquire::http::User-Agent="$APT_UA_MARKER"
}

apt_fetch_failed() {
  case "$1" in 124|137) return 0 ;; esac
  grep -Eqi 'Could not (connect|resolve)|Temporary failure resolving|Connection (failed|refused|timed out)|Could not handshake|Network is unreachable|[45][0-9][0-9] .*\[IP:' "$PKG_LOG"
}

apt_install_packages() {
  local code=$1 action=$2 file rc stage
  shift 2
  while :; do
    if [ -n "$system_repo" ]; then
      [ -n "$APT_TMP_SOURCE" ] || APT_TMP_SOURCE=$(mktemp "${TMPDIR:-/tmp}/beecodeai-apt.XXXXXX")
      apt_temp_source >"$APT_TMP_SOURCE"
      if [ -n "$docker_repo" ]; then apt_docker_source "$APT_PARTS/docker.gpg" >>"$APT_TMP_SOURCE"; fi
    elif [ -n "$docker_repo" ]; then
      for file in /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; do
        if [ -f "$file" ] && [ "${file##*/}" != docker.list ]; then ln -s "$file" "$APT_PARTS/"; fi
      done
      apt_docker_source "$APT_PARTS/docker.gpg" >"$APT_PARTS/docker.list"
    fi

    stage=update
    if pkg_run apt_run update -qq; then
      stage=download
      if pkg_run apt_run install --download-only -y -qq "$@"; then break; else rc=$?; fi
    else
      rc=$?
      if [ "$rc" = 124 ] || [ "$rc" = 137 ]; then kill_apt_fetch; fi
    fi
    # 只对超时或网络获取失败换源，签名、磁盘、锁和依赖问题原样报错。
    if [ "$system_repo" = "$tencent" ] || pkg_lock_hit || ! apt_fetch_failed "$rc"; then
      if [ "$stage" = update ]; then
        if [ -n "$docker_repo" ]; then pkg_fail docker.repo_unreachable "更新 docker-ce 源索引"; fi
        if [ -n "$system_repo" ]; then pkg_fail docker.repo_unreachable "更新备用系统软件源"; fi
        pkg_fail docker.repo_unreachable "更新系统软件源索引"
      fi
      pkg_fail "$code" "$action"
    fi
    if [ -z "$system_repo" ]; then
      system_repo=$ustc
      log "系统软件源较慢或不可用，切换到中科大镜像…"
    else
      system_repo=$tencent
      log "系统软件源较慢或不可用，切换到腾讯云镜像…"
    fi
    if [ "$docker_repo" = "$ustc" ]; then
      docker_repo=$tencent
      log "Docker 较慢或不可用，切换到腾讯云镜像…"
    fi
  done
  pkg_run apt_run install --no-download -y -qq "$@" || pkg_fail "$code" "$action"
}

install_docker_apt() {
  local mode=${1:-} id="" codename="" action
  local -a pkgs
  local ustc=https://mirrors.ustc.edu.cn tencent=https://mirrors.cloud.tencent.com
  local system_repo="" docker_repo=""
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
  log "更新软件源索引…"
  apt_install_packages docker.deps_failed "安装 ca-certificates / curl / gnupg" ca-certificates curl gnupg

  # 先用临时源完成安装，失败时保留用户已有的 docker.list 和密钥。
  # signed-by 由 _apt 读取，不能放在用户私有的 TMPDIR 下，也不能继承受限 umask。
  APT_PARTS=$(mktemp -d /tmp/beecodeai-apt.XXXXXX) || fail docker.repo_key_failed "创建 Docker 公钥目录失败"
  chmod 755 "$APT_PARTS" || fail docker.repo_key_failed "设置 Docker 公钥目录权限失败"
  docker_repo=$ustc
  if [ "$system_repo" = "$tencent" ]; then docker_repo=$tencent; fi
  if ! apt_docker_key; then
    if [ "$docker_repo" = "$tencent" ]; then
      fail docker.repo_key_failed "下载 docker-ce GPG key 失败。请检查网络后重跑"
    fi
    docker_repo=$tencent
    log "Docker 较慢或不可用，切换到腾讯云镜像…"
    apt_docker_key || fail docker.repo_key_failed "下载 docker-ce GPG key 失败。请检查网络后重跑"
  fi
  gpg --dearmor --yes -o "$APT_PARTS/docker.gpg" "$APT_PARTS/key" || fail docker.repo_key_failed "Docker 公钥无效"
  chmod 644 "$APT_PARTS/docker.gpg" || fail docker.repo_key_failed "设置 Docker 公钥权限失败"

  pkgs=(docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin)
  action="安装 docker-ce"
  if [ "$mode" = "plugin" ]; then
    pkgs=(docker-compose-plugin)
    action="补装 Compose 插件"
    log "补装 Compose v2 插件（${id} / ${codename}）…"
  else
    log "安装 Docker（${id} / ${codename}）…"
  fi
  apt_install_packages docker.install_failed "$action" "${pkgs[@]}"
  $SUDO install -m 0755 -d /etc/apt/keyrings &&
    $SUDO install -m 0644 "$APT_PARTS/docker.gpg" /etc/apt/keyrings/docker.gpg &&
    apt_docker_source /etc/apt/keyrings/docker.gpg | $SUDO tee /etc/apt/sources.list.d/docker.list >/dev/null ||
    fail docker.install_failed "保存 Docker 软件源失败"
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

start_docker_service() {
  if command -v systemctl >/dev/null 2>&1; then
    $SUDO systemctl enable --now docker >/dev/null 2>&1 || $SUDO systemctl start docker >/dev/null 2>&1 || true
  elif command -v service >/dev/null 2>&1; then
    $SUDO service docker start >/dev/null 2>&1 || true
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