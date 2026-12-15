import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readIncludeSources, renderInstallScript } from "./build-install-script.mjs";

/**
 * 安装器行为回归：用构建同款 renderInstallScript 组装（内联 json_get）后，
 * 用临时 HOME 与 PATH 替身跑真实安装脚本。
 *
 * 只改测试环境，不改被测脚本：docker / curl / systemctl / df / id / grep 都是
 * 模拟「机器状态」的替身（没有 Docker、没有权限、云厂商 metadata、WSL 内核…），
 * 脚本本身跑的是仓库里的那一份。
 *
 * 验收口径：只验当前代码库——不连正式站点、不依赖云端部署；上报 origin 覆盖到本地监听，
 * 接口不可用也要求安装成功。
 */

const TEMPLATE = readFileSync(new URL("./installer/install-quick.sh", import.meta.url), "utf8");
const START_FIELDS = [
	"serverId",
	"previousBuildId",
	"platform",
	"arch",
	"buildId",
	"os",
	"installPrivilege",
	"containerEngine",
	"containerEngineVersion",
	"containerComposeVersion",
	"containerEngineUsable",
	"diskFreeGb",
	"publicUrlSource",
];
const END_FIELDS = ["serverId", "code"];
const INCLUDES = readIncludeSources(fileURLToPath(new URL("./installer/", import.meta.url)));
const INSTALL_DOCKER = INCLUDES["# __INCLUDE_INSTALL_DOCKER__"];

const DOCKER_STUB = `#!/usr/bin/env bash
# docker 替身：只实现安装器用到的子命令，并按需模拟故障。
log="\${STUB_LOG:?}"
echo "docker $*" >>"$log"
cmd="\${1:-}"
shift || true
case "$cmd" in
  --version)
    if [ "\${STUB_ENGINE:-docker}" = "podman" ]; then
      printf 'Emulate Docker CLI using podman.\n'
      printf 'podman version 5.8.2\n'
      exit 0
    fi
    printf 'Docker version 27.3.1, build deadbeef\n'
    ;;
  info)
    fmt=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --format) fmt="\${2:-}"; shift 2 ;;
        *) shift ;;
      esac
    done
    # 裸起 dockerd 之后（marker 存在）就当 Docker 已可用。
    if [ -n "\${STUB_BARE_DOCKERD_MARKER:-}" ] && [ -f "\${STUB_BARE_DOCKERD_MARKER:-}" ]; then
      case "$fmt" in
        *DockerRootDir*) printf '%s\n' "\${STUB_DOCKER_ROOT:-\${HOME:?}}" ;;
        *MemTotal*) printf '8589934592\n' ;;
        *NCPU*) printf '4\n' ;;
        *) exit 0 ;;
      esac
      exit 0
    fi
    if [ "\${STUB_INFO_FAIL:-0}" = "1" ] && [ -z "\${STUB_VIA_SUDO:-}" ]; then exit 1; fi
    # 以普通用户身份探测（--run-as 的 sudo -u）：模拟「用户还不能用 Docker」，
    # 授权（usermod）后由 marker 文件模拟组生效。
    if [ "\${STUB_USER_DOCKER_FAIL:-0}" = "1" ] && [ -n "\${STUB_AS_USER:-}" ]; then
      [ -n "\${STUB_USER_GRANTED_FILE:-}" ] && [ -f "\${STUB_USER_GRANTED_FILE:-}" ] || exit 1
    fi
    case "$fmt" in
      *DockerRootDir*) printf '%s\n' "\${STUB_DOCKER_ROOT:-\${HOME:?}}" ;;
      *MemTotal*) printf '8589934592\n' ;;
      *NCPU*) printf '4\n' ;;
      *) exit 0 ;;
    esac
    ;;
  compose)
    if [ "\${STUB_COMPOSE_MISSING:-0}" = "1" ] || [ "\${STUB_ENGINE:-docker}" = "podman" ]; then exit 1; fi
    if [ "\${1:-}" = "version" ]; then
      printf 'Docker Compose version v2.29.7\n'
      exit 0
    fi
    if [ "\${STUB_COMPOSE_UP_SLEEP:-0}" -gt 0 ]; then sleep "\${STUB_COMPOSE_UP_SLEEP}"; fi
    exit 0
    ;;
  image)
    if [ "\${1:-}" = "inspect" ] && [ "\${STUB_IMAGE_PRESENT:-1}" != "1" ]; then exit 1; fi
    exit 0
    ;;
  pull)
    if [ "\${STUB_PULL_FAIL:-0}" = "1" ]; then
      printf 'Error response from daemon: pull access denied for test\n' >&2
      exit 1
    fi
    exit 0
    ;;
  load)
    if [ "\${STUB_LOAD_FAIL:-0}" = "1" ]; then
      printf 'Error response from daemon: load failed for test\n' >&2
      exit 1
    fi
    exit 0
    ;;
  inspect)
    fmt=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --format) fmt="\${2:-}"; shift 2 ;;
        *) shift ;;
      esac
    done
    case "$fmt" in
      *NetworkSettings.Networks*) printf '%s\n' "\${STUB_CONTAINER_NETWORKS:-1}" ;;
      *) printf '%s\n' "\${STUB_CONTAINER_STATUS-healthy}" ;;
    esac
    ;;
  logs)
    # 真实 docker 把容器 stderr 原样写到自己的 stderr；PostgreSQL 日志全走 stderr。
    if [ -n "\${STUB_CONTAINER_LOGS:-}" ]; then printf '%s\n' "\${STUB_CONTAINER_LOGS}" >&2; fi
    exit 0
    ;;
  *) exit 0 ;;
esac
`;

const CURL_STUB = `#!/usr/bin/env bash
# curl 替身：记录每次调用与请求体，并按 URL 模拟站点接口、健康检查、metadata 与 install.sh。
log="\${STUB_LOG:?}"
echo "curl $*" >>"$log"
url=""
prev=""
w_code=0
case " $* " in *'%{http_code}'*) w_code=1 ;; esac
for a in "$@"; do
  case "$prev" in
    --data|--data-binary|--data-raw) echo "BODY $a" >>"$log" ;;
  esac
  prev="$a"
  url="$a"
done
emit() {
  printf '%s' "$1"
  [ "$w_code" = "1" ] && printf '\n200'
}
# 模拟机器级代理：访问本机且命令行/环境都没绕代理时，请求被代理接走（代理到不了本机）。
# 与真实 curl 一致：no_proxy 按 URL 的 host 匹配，localhost 只认 localhost，127.0.0.1 只认 127.0.0.1。
if [ "\${STUB_LOOPBACK_PROXY:-0}" = "1" ]; then
  case " $* " in
    *" --noproxy "*) ;;
    *)
      hostport="\${url#*://}"
      hostport="\${hostport%%/*}"
      if [ "\${hostport:0:1}" = "[" ]; then
        host="\${hostport:1}"
        host="\${host%%]*}"
      else
        host="\${hostport%%:*}"
      fi
      case "$host" in
        localhost|127.0.0.1|::1)
          case ",\${no_proxy:-\${NO_PROXY:-}}," in
            *",$host,"*) ;;
            *) echo "curl: (7) Failed to connect to proxy" >&2; exit 7 ;;
          esac
          ;;
      esac
      ;;
  esac
fi
case "$url" in
  *api/install/start)
    [ "\${STUB_START_FAIL:-0}" = "1" ] && exit 7
    [ -n "\${STUB_START_BODY:-}" ] && emit "$STUB_START_BODY"
    exit 0
    ;;
  *api/install/end)
    [ "\${STUB_END_FAIL:-0}" = "1" ] && exit 7
    [ -n "\${STUB_END_BODY:-}" ] && emit "$STUB_END_BODY"
    exit 0
    ;;
  *api/server/health)
    if [ -n "\${STUB_HEALTH_FAIL_AFTER:-}" ]; then
      _count="\${STUB_LOG:?}.health_calls"
      _n=$(cat "$_count" 2>/dev/null || printf 0)
      _n=$((_n + 1))
      printf '%s' "$_n" >"$_count"
      [ "$_n" -gt "\${STUB_HEALTH_FAIL_AFTER}" ] && exit 22
    fi
    [ "\${STUB_HEALTH_FAIL:-0}" = "1" ] && exit 22
    if [ -n "\${STUB_HEALTH_BODY:-}" ]; then
      emit "$STUB_HEALTH_BODY"
    else
      emit '{"ready":true,"initialized":false}'
    fi
    exit 0
    ;;
  *api/server/liveness)
    [ "\${STUB_LIVENESS_FAIL:-0}" = "1" ] && exit 22
    if [ -n "\${STUB_LIVENESS_BODY:-}" ]; then
      emit "$STUB_LIVENESS_BODY"
    else
      emit '{"service":"beecodeai-server","buildId":"test-build"}'
    fi
    exit 0
    ;;
  *api/bootstrap/daemonInstallConfig)
    emit '{"daemonInstallConfig":"cfg123"}'
    exit 0
    ;;
  */install.sh)
    [ "\${STUB_INSTALL_SH_FAIL:-0}" = "1" ] && exit 22
    if [ -n "\${STUB_INSTALL_SH_BODY:-}" ]; then
      emit "$STUB_INSTALL_SH_BODY"
    else
      emit '#!/usr/bin/env bash
set -euo pipefail
SERVER="\${STUB_INSTALL_SH_SERVER:-}"
if [ -n "$SERVER" ]; then
  curl -fsSL -o /dev/null "$SERVER/dl/test/daemon"
fi
exit 0'
    fi
    exit 0
    ;;
  */dl/*)
    emit 'fake-binary'
    exit 0
    ;;
  *meta-data/public-ipv4)
    [ -n "\${STUB_METADATA_IP:-}" ] || exit 22
    printf '%s' "$STUB_METADATA_IP"
    exit 0
    ;;
esac
exit 22
`;

const PODMAN_STUB = `#!/usr/bin/env bash
# podman 替身：只实现安装器用到的子命令。
log="\${STUB_LOG:?}"
echo "podman $*" >>"$log"
cmd="\${1:-}"
shift || true
case "$cmd" in
  --version) printf 'podman version 4.9.4\\n' ;;
  info)
    fmt=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --format) fmt="\${2:-}"; shift 2 ;;
        *) shift ;;
      esac
    done
    if [ "\${STUB_INFO_FAIL:-0}" = "1" ] && [ -z "\${STUB_VIA_SUDO:-}" ]; then exit 1; fi
    case "$fmt" in
      *Host.MemTotal*) printf '8589934592\\n' ;;
      *Host.CPUs*) printf '4\\n' ;;
      *Store.GraphRoot*) printf '%s\\n' "\${HOME:?}" ;;
      *) exit 0 ;;
    esac
    ;;
  compose)
    if [ "\${STUB_COMPOSE_MISSING:-0}" = "1" ]; then exit 1; fi
    exit 0
    ;;
  image)
    if [ "\${1:-}" = "inspect" ] && [ "\${STUB_IMAGE_PRESENT:-1}" != "1" ]; then exit 1; fi
    exit 0
    ;;
  inspect)
    fmt=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --format) fmt="\${2:-}"; shift 2 ;;
        *) shift ;;
      esac
    done
    case "$fmt" in
      *NetworkSettings.Networks*) printf '%s\\n' "\${STUB_CONTAINER_NETWORKS:-1}" ;;
      *) printf '%s\\n' "\${STUB_CONTAINER_STATUS-healthy}" ;;
    esac
    ;;
  *) exit 0 ;;
esac
`;

const PODMAN_COMPOSE_STUB = `#!/usr/bin/env bash
echo "podman-compose $*" >>"\${STUB_LOG:?}"
case " $* " in
  *" --version "*)
    [ "\${STUB_COMPOSE_MISSING:-0}" = "1" ] && exit 1
    printf 'podman-compose version: 1.0.6\\n'
    ;;
esac
exit 0
`;

// 测试里绝不真的动系统包管理器：记录调用后失败（补装/安装都会落到失败提示）。
// STUB_APT_FAIL 模拟指定阶段的失败：lock-update / lock-install / net-update。
const PKG_STUB = `#!/usr/bin/env bash
echo "\${0##*/} $*" >>"\${STUB_LOG:?}"
kind=other
case " $* " in
  *" update "*) kind=update ;;
  *" install "*) kind=install ;;
esac
lock() {
  printf 'E: Could not get lock %s. It is held by process 1180 (apt-get)\\n' "$1" >&2
  printf 'E: Unable to lock directory %s\\n' "$2" >&2
  exit 100
}
case "\${STUB_APT_FAIL:-}" in
  lock-update)
    [ "$kind" = update ] && lock /var/lib/apt/lists/lock /var/lib/apt/lists/
    ;;
  lock-install)
    [ "$kind" = update ] && exit 0
    [ "$kind" = install ] && lock /var/lib/dpkg/lock-frontend /var/lib/dpkg/
    ;;
  bad-signature)
    echo "E: The following signatures were invalid: BADSIG" >&2
    exit 100 ;;
  broken-deps)
    [ "$kind" = update ] && exit 0
    echo "E: Unmet dependencies" >&2
    exit 100 ;;
  local-install)
    case " $* " in
      *" --no-download "*) echo "E: Download is disabled" >&2; exit 100 ;;
    esac
    exit 0 ;;
  net-update)
    if [ "$kind" = update ]; then
      echo "E: Failed to fetch http://archive.ubuntu.com/ubuntu/dists/noble/InRelease  Connection timed out" >&2
      exit 100
    fi
    ;;
esac
exit 1
`;

const SUDO_STUB = `#!/usr/bin/env bash
# sudo 替身：默认不可用；STUB_SUDO_OK=1 时模拟免密提权。
# sudo -u <user> 由 root 调用，不需要密码；用 STUB_AS_USER 模拟身份切换。
log="\${STUB_LOG:?}"
echo "sudo $*" >>"$log"
args=()
as_user=""
while [ $# -gt 0 ]; do
  case "$1" in
    -n|-E|-H) shift ;;
    -u) as_user="\${2:-}"; shift 2 ;;
    *) args+=("$1"); shift ;;
  esac
done
[ \${#args[@]} -gt 0 ] || exit 0
if [ -n "$as_user" ]; then
  # 模拟交接失败：sudo 能跑，但目标用户的安装器没被拉起来。
  if [ "\${STUB_SUDO_FAIL_STAGE:-0}" = "1" ]; then
    case " \${args[*]} " in *" --deploy-stage "*) echo "sudo: 目标用户无法启动安装器" >&2; exit 1 ;; esac
  fi
  STUB_AS_USER="$as_user" STUB_VIA_SUDO=1 "\${args[@]}"
  exit $?
fi
[ "\${STUB_SUDO_OK:-0}" = "1" ] || exit 1
STUB_VIA_SUDO=1 "\${args[@]}"
`;

const SYSTEMCTL_STUB = `#!/usr/bin/env bash
echo "systemctl $*" >>"\${STUB_LOG:?}"
# 模拟「服务已安装但没在运行」：is-active 失败。
if [ "\${STUB_SYSTEMCTL_INACTIVE:-0}" = "1" ] && [ "\${1:-}" = "is-active" ]; then exit 3; fi
# 模拟没有 systemd 管理（WSL 未开 systemd）。
if [ "\${STUB_NO_SYSTEMD:-0}" = "1" ] && [ "\${1:-}" = "is-system-running" ]; then exit 1; fi
exit 0
`;

const SETSID_STUB = `#!/usr/bin/env bash
# setsid 替身：记录“裸起 dockerd”，并假装 dockerd 已经在后台跑起来。
echo "setsid $*" >>"\${STUB_LOG:?}"
[ -n "\${STUB_BARE_DOCKERD_MARKER:-}" ] && : >"\${STUB_BARE_DOCKERD_MARKER}"
exit 0
`;

const DOCKERD_STUB = `#!/usr/bin/env bash
echo "dockerd $*" >>"\${STUB_LOG:?}"
exit 0
`;

const UNAME_STUB = `#!/usr/bin/env bash
# 只替换 uname -r（模拟 WSL 内核），其它参数交给真实 uname。
if [ "\${1:-}" = "-r" ] && [ -n "\${STUB_UNAME_RE:-}" ]; then printf '%s\n' "\${STUB_UNAME_RE}"; exit 0; fi
exec /usr/bin/uname "$@"
`;

const PS_STUB = `#!/usr/bin/env bash
# 只替换 ps -p 1 -o comm=（PID 1 是谁），其它参数交给真实 ps。
if [ "\${1:-}" = "-p" ] && [ "\${2:-}" = "1" ]; then printf '%s\n' "\${STUB_PID1:-systemd}"; exit 0; fi
exec /usr/bin/ps "$@"
`;

const DF_STUB = `#!/usr/bin/env bash
echo "df $*" >>"\${STUB_LOG:?}"
[ "\${STUB_DF_FAIL:-0}" = "1" ] && exit 1
# 模拟 Docker 数据目录 root 独占：普通用户 df 失败，提权后成功。
if [ "\${STUB_DF_DENY:-0}" = "1" ] && [ -z "\${STUB_VIA_SUDO:-}" ]; then exit 1; fi
exec /usr/bin/df "$@"
`;

const ID_STUB = `#!/usr/bin/env bash
# 模拟身份：默认 root；sudo -u <user> 切出的进程由 STUB_AS_USER 标识。
# id -u <name> 用于用户存在性检查：只认 STUB_KNOWN_USER（默认 tester）和 root。
if [ "\${1:-}" = "-u" ] && [ -n "\${2:-}" ]; then
  [ "\${2}" = "\${STUB_KNOWN_USER:-tester}" ] || [ "\${2}" = "root" ] || exit 1
  [ "\${2}" = "root" ] && { printf '0\n'; exit 0; }
  printf '1000\n'
  exit 0
fi
if [ -n "\${STUB_AS_USER:-}" ]; then
  case "\${1:-}" in
    -u) printf '1000\n' ;;
    -un) printf '%s\n' "\$STUB_AS_USER" ;;
    *) exec /usr/bin/id "$@" ;;
  esac
else
  case "\${1:-}" in
    -u) printf '0\n' ;;
    -un) printf 'root\n' ;;
    *) exec /usr/bin/id "$@" ;;
  esac
fi
`;

const USRMOD_STUB = `#!/usr/bin/env bash
# usermod 替身：记录调用；成功时写 marker，模拟加组后用户可用 Docker。
echo "usermod $*" >>"\${STUB_LOG:?}"
if [ "\${STUB_USERMOD_FAIL:-0}" = "1" ]; then
  echo "usermod: group 'docker' does not exist" >&2
  exit 6
fi
[ -n "\${STUB_USER_GRANTED_FILE:-}" ] && : >"\${STUB_USER_GRANTED_FILE}"
exit 0
`;

const GETENT_STUB = `#!/usr/bin/env bash
case "\${1:-} \${2:-}" in
  "group docker")
    [ "\${STUB_NO_DOCKER_GROUP:-0}" = "1" ] && exit 2
    echo "docker:x:999:"
    exit 0
    ;;
  "passwd "*)
    # 目标用户家目录：测试里就是隔离的 HOME；真实环境走系统 getent。
    # 不限定只认 tester：--run-as 允许大写/点号等系统已认可的用户名。
    printf '%s:x:1000:1000::%s:/bin/bash\\n' "\${2:?}" "\${HOME:?}"
    exit 0
    ;;
esac
exec /usr/bin/getent "$@"
`;

const TAILSCALE_STUB = `#!/usr/bin/env bash
# 替身：本机装了 tailscale、但没有登录（status 无输出）。
exit 1
`;

const GREP_STUB = `#!/usr/bin/env bash
# 模拟 WSL 内核：只有 /proc/version 的 microsoft 探测为真，其余交给真正的 grep。
case "$*" in
  "-qi microsoft /proc/version") exit 0 ;;
esac
exec /usr/bin/grep "$@"
`;

// 监听表替身：端口来自 STUB_LISTENING_PORTS（空格分隔）；默认空表，保证测试不读宿主机真实端口。
// STUB_LISTENING_UNAVAILABLE=1 模拟 ss/netstat 都读不到，用来验「静默跳过检测」。
const SS_STUB = `#!/usr/bin/env bash
echo "ss $*" >>"\${STUB_LOG:?}"
[ "\${STUB_LISTENING_UNAVAILABLE:-0}" = "1" ] && exit 1
printf 'State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\\n'
for port in \${STUB_LISTENING_PORTS:-}; do
  printf 'LISTEN 0 4096 0.0.0.0:%s 0.0.0.0:*\\n' "$port"
done
`;

const NETSTAT_STUB = `#!/usr/bin/env bash
echo "netstat $*" >>"\${STUB_LOG:?}"
[ "\${STUB_LISTENING_UNAVAILABLE:-0}" = "1" ] && exit 1
printf 'Active Internet connections (including servers)\\nProto Recv-Q Send-Q Local Address Foreign Address (state)\\n'
for port in \${STUB_LISTENING_PORTS:-}; do
  printf 'tcp4 0 0 127.0.0.1.%s *.* LISTEN\\n' "$port"
done
`;

/** 渲染安装器模板：与构建共用 renderInstallScript，内联 json_get 并替换占位符。 */
function renderInstaller(dir) {
	const text = renderInstallScript(TEMPLATE, {
		origin: "https://install.test",
		buildId: "test-build",
		registry: "registry.test",
		postgresImage: "postgres:test",
		meilisearchImage: "meilisearch:test",
		includes: INCLUDES,
	});
	assert.match(text, /json_get\(\)/, "组装后的安装器缺少 json_get");
	assert.match(text, /install_docker\(\)/, "组装后的安装器缺少 install_docker");
	assert.match(text, /start_stack\(\)/, "组装后的安装器缺少 start_stack");
	const file = join(dir, "install-quick.sh");
	writeFileSync(file, text);
	chmodSync(file, 0o755);
	return file;
}

function writeStub(binDir, name, body) {
	const file = join(binDir, name);
	writeFileSync(file, body);
	chmodSync(file, 0o755);
}

/**
 * 建一个隔离环境：临时 HOME、替身 bin、日志与配置目录。
 * env 里的值会覆盖替身行为；默认值模拟「Docker 正常可用」。
 */
function makeEnv(dir) {
	const home = join(dir, "home");
	const bin = join(dir, "bin");
	const tmp = join(dir, "tmp");
	for (const path of [home, bin, tmp]) mkdirSync(path, { recursive: true });
	writeStub(bin, "docker", DOCKER_STUB);
	writeStub(bin, "podman", PODMAN_STUB);
	writeStub(bin, "podman-compose", PODMAN_COMPOSE_STUB);
	// 测试机不能真的装包：包管理器一律记录后失败。
	for (const name of ["apt-get", "dnf", "yum"]) writeStub(bin, name, PKG_STUB);
	// 包管理器已替身，不让宿主或其他容器里的 apt 进程触发等锁。
	writeStub(bin, "pgrep", "#!/bin/sh\nexit 1\n");
	writeStub(bin, "curl", CURL_STUB);
	writeStub(bin, "sudo", SUDO_STUB);
	writeStub(bin, "systemctl", SYSTEMCTL_STUB);
	writeStub(bin, "setsid", SETSID_STUB);
	writeStub(bin, "dockerd", DOCKERD_STUB);
	writeStub(bin, "uname", UNAME_STUB);
	writeStub(bin, "ps", PS_STUB);
	writeStub(bin, "usermod", USRMOD_STUB);
	writeStub(bin, "getent", GETENT_STUB);
	writeStub(bin, "df", DF_STUB);
	writeStub(bin, "tailscale", TAILSCALE_STUB);
	writeStub(bin, "ss", SS_STUB);
	writeStub(bin, "netstat", NETSTAT_STUB);
	return {
		dir,
		home,
		bin,
		script: renderInstaller(dir),
		configDir: join(home, "deploy", "beecodeai-prod", "config"),
		env: {
			HOME: home,
			TMPDIR: tmp,
			PATH: bin + ":" + process.env.PATH,
			STUB_LOG: join(dir, "calls.log"),
			STUB_HEALTH_BODY: '{"ready":true,"initialized":false}',
			STUB_LIVENESS_BODY: '{"service":"beecodeai-server","buildId":"test-build"}',
			// 默认模拟机器级代理：本机请求没带 --noproxy 就会被代理接走并失败。
			STUB_LOOPBACK_PROXY: "1",
		},
	};
}

/** 预置 deploy.env（模拟已安装过、或配置属于别的部署）。 */
function seedEnv(env, lines) {
	mkdirSync(env.configDir, { recursive: true });
	writeFileSync(join(env.configDir, "deploy.env"), lines.join("\n") + "\n", "utf8");
}

/** 预置任意代号的部署目录（只写 config/deploy.env，模拟安装器创建过或首装失败）。 */
function seedDeployment(env, code, lines = []) {
	const configDir = join(env.home, "deploy", `beecodeai-${code}`, "config");
	mkdirSync(configDir, { recursive: true });
	writeFileSync(join(configDir, "deploy.env"), lines.length ? lines.join("\n") + "\n" : "", "utf8");
	return configDir;
}

function deploymentDir(env, code) {
	return join(env.home, "deploy", `beecodeai-${code}`);
}

function readEnvFile(env) {
	const file = join(env.configDir, "deploy.env");
	if (!existsSync(file)) return {};
	const values = {};
	for (const line of readFileSync(file, "utf8").split("\n")) {
		const index = line.indexOf("=");
		if (index > 0) values[line.slice(0, index)] = line.slice(index + 1);
	}
	return values;
}

function readLog(env) {
	const file = env.env.STUB_LOG;
	return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

function startBodies(env) {
	return readLog(env)
		.filter((line) => line.startsWith("BODY "))
		.map((line) => JSON.parse(line.slice(5)))
		.filter((body) => body.containerEngine !== undefined);
}

function endBodies(env) {
	return readLog(env)
		.filter((line) => line.startsWith("BODY "))
		.map((line) => JSON.parse(line.slice(5)))
		.filter((body) => body.code !== undefined);
}

function runInstaller(env, args = [], extraEnv = {}, options = {}) {
	return new Promise((resolve) => {
		execFile(
			"bash",
			[env.script, ...args],
			{
				cwd: env.dir,
				env: { ...env.env, ...extraEnv },
				timeout: options.timeout ?? 60_000,
				encoding: "utf8",
			},
			(error, stdout, stderr) => {
				const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
				resolve({ code, stdout, stderr });
			},
		);
	});
}

function makeDir() {
	return mkdtempSync(join(tmpdir(), "beecodeai-installer-"));
}

/** 从真实脚本（主模板或任一内联源文件）里抽出一个函数（保持单一真源，避免测试复制一份实现）。 */
function extractFunction(name) {
	for (const text of [TEMPLATE, ...Object.values(INCLUDES)]) {
		const lines = text.split("\n");
		const start = lines.findIndex((line) => line.startsWith("" + name + "() {"));
		if (start < 0) continue;
		const end = lines.indexOf("}", start);
		assert.ok(end > start, "函数 " + name + " 没有闭合");
		return lines.slice(start, end + 1).join("\n");
	}
	assert.fail("脚本里找不到函数 " + name);
}

function runBash(dir, script) {
	return new Promise((resolve) => {
		execFile("bash", ["-c", script], { cwd: dir, encoding: "utf8", timeout: 30_000 }, (error, stdout, stderr) => {
			resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr });
		});
	});
}

/**
 * 直接跑真实的 install-docker.sh（构建时内联的就是这一份），只替身 apt-get 与外部副作用。
 * 开发机/CI 通常装了 Docker，没法靠 PATH 模拟「本机没有 Docker」，所以这里只验
 * install_docker_apt 的包管理器处理（锁重试、归因、换源）；完整安装流程由其他用例覆盖。
 */
async function runInstallDockerApt(dir, aptFail) {
	const bin = join(dir, "bin");
	const tmp = join(dir, "tmp");
	const logFile = join(dir, "calls.log");
	mkdirSync(bin, { recursive: true });
	mkdirSync(tmp, { recursive: true });
	writeStub(bin, "apt-get", PKG_STUB);
	writeStub(bin, "apt-config", '#!/bin/sh\necho "archives=$TMPDIR"\n');
	writeStub(bin, "pgrep", "#!/bin/sh\nexit 1\n");
	const script = [
		"set -euo pipefail",
		'export PATH="' + bin + ':$PATH"',
		'export TMPDIR="' + tmp + '"',
		'export STUB_LOG="' + logFile + '"',
		'export STUB_APT_FAIL="' + aptFail + '"',
		'fail() { printf "FAIL %s %s\\n" "$1" "$2" >&2; exit 9; }',
		'log() { printf "LOG %s\\n" "$*" >&2; }',
		'warn() { printf "WARN %s\\n" "$*" >&2; }',
		"sleep() { :; }",
		'SUDO=""',
		"OS=Linux",
		"DOCKER_SHELL=0",
		"ENGINE=none",
		"ENGINE_BIN=docker",
		INSTALL_DOCKER,
		"install_docker_apt",
	].join("\n");
	const result = await runBash(dir, script);
	const calls = existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter(Boolean) : [];
	return { ...result, calls };
}

/** 数替身被调用的次数：用于确认锁冲突确实走了有界重试，而不是一次就失败。 */
function countAptCalls(calls, action) {
	return calls.filter((line) => line.startsWith("apt-get " + action + " ")).length;
}

test("成功安装：13 个开始字段、127.0.0.1 自检、写入 INSTALLED_BUILD_ID", { skip: process.platform !== "linux" }, async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		// 首装时服务端还没起来（liveness 里没有版本）：previousBuildId 必须是 null。
		const result = await runInstaller(env, [], {
			STUB_METADATA_IP: "203.0.113.10",
			STUB_LIVENESS_BODY: '{"service":"beecodeai-server","buildId":""}',
		});
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stdout, /安装完成/);

		const values = readEnvFile(env);
		assert.match(values.BEECODEAI_SERVER_ID, /^[0-9a-f]{32}$/);
		assert.equal(values.INSTALLED_BUILD_ID, "test-build");
		assert.equal(values.SERVER_BUILD_ID, "test-build");
		assert.equal(values.PUBLIC_URL_SOURCE, "cloud-metadata");
		assert.equal(values.PUBLIC_URL, "http://203.0.113.10:9630");

		const starts = startBodies(env);
		assert.equal(starts.length, 1);
		const body = starts[0];
		assert.deepEqual(Object.keys(body).sort(), [...START_FIELDS].sort());
		assert.equal(body.serverId, values.BEECODEAI_SERVER_ID);
		assert.equal(body.previousBuildId, null);
		assert.equal(body.platform, "linux");
		assert.equal(body.buildId, "test-build");
		assert.equal(body.installPrivilege, "user");
		assert.match(body.os, /^[a-z0-9._-]+$/);
		assert.equal(body.containerEngine, "docker");
		assert.equal(body.containerEngineVersion, "27.3.1");
		assert.equal(body.containerComposeVersion, "2.29.7");
		assert.equal(body.containerEngineUsable, true);
		assert.equal(typeof body.diskFreeGb, "number");

		// 18+ 镜像的数据目录在卷内 18/docker，卷必须挂到 /var/lib/postgresql；
		// 还挂 /var/lib/postgresql/data 的话数据会落到匿名卷，容器重建就丢。
		const compose = readFileSync(join(env.home, "deploy", "beecodeai-prod", "compose.yaml"), "utf8");
		assert.match(compose, /postgres-data:\/var\/lib\/postgresql\s*$/m);
		assert.doesNotMatch(compose, /\/var\/lib\/postgresql\/data/);
		assert.doesNotMatch(compose, /PGDATA:/);
		// 没写 PUBLIC_URLS 时不产生该键（空值会覆盖 --only-server 的 server.env）。
		assert.doesNotMatch(compose, /BEECODEAI_SERVER_PUBLIC_URLS/);
		assert.ok(body.diskFreeGb > 0);
		assert.equal(body.publicUrlSource, "cloud-metadata");
		const ends = endBodies(env);
		assert.equal(ends.length, 1);
		assert.deepEqual(Object.keys(ends[0]).sort(), [...END_FIELDS].sort());
		assert.equal(ends[0].code, "success");
		assert.equal(ends[0].serverId, body.serverId);
		assert.match(result.stdout, /正在安装。遇到问题：访问 https:\/\/code\.ezboti\.com\/ 联系我们/);

		const log = readLog(env);
		assert.ok(
			log.some((line) => line.includes("http://127.0.0.1:9630/api/server/liveness")),
			"服务端状态检查必须走 127.0.0.1",
		);
		assert.equal(
			log.filter((line) => line.includes("/api/server/liveness")).length,
			1,
			"读上一版 buildId 只发一次 liveness，不回落 health",
		);
		assert.ok(
			log.some((line) => line.includes("http://127.0.0.1:9630/install.sh")),
			"下载引导脚本必须走 127.0.0.1",
		);
		assert.deepEqual(
			log.filter((line) => line.includes("203.0.113.10") && line.startsWith("curl ")),
			[],
			"不能用公网地址访问自己",
		);
		assert.deepEqual(
			log.filter((line) => line.startsWith("sudo ") && line !== "sudo -n true"),
			[],
			"Docker 可用时不应调用 sudo（权限类型探测除外）",
		);
		assert.match(result.stdout, /打不开？.*安全组放行入方向 TCP 9630/);

		const loopbackCurls = log.filter((line) => line.startsWith("curl ") && line.includes("127.0.0.1"));
		assert.ok(loopbackCurls.length > 0, "安装过程必须访问 127.0.0.1");
		for (const line of loopbackCurls) assert.match(line, /--noproxy/, "本机请求必须绕代理：" + line);
		for (const line of log.filter((line) => line.startsWith("curl ") && line.includes("/api/install/"))) {
			assert.doesNotMatch(line, /--noproxy/, "上报必须走代理：" + line);
		}
		assert.deepEqual(
			log.filter((line) => line.startsWith("docker rm -f ")),
			[],
			"容器健康时不能删除",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("PUBLIC_URLS 原样写进 compose；没有这个键时与今天一致", { skip: process.platform !== "linux" }, async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		seedEnv(env, [
			"DEPLOYMENT=prod",
			"PORT=9630",
			"PUBLIC_URL=http://203.0.113.10:9630",
			"PUBLIC_URL_AUTO=0",
			"PUBLIC_URL_SOURCE=explicit",
			"PUBLIC_URLS=http://192.168.1.20:9630,http://100.64.0.10:9630",
		]);
		const result = await runInstaller(env, []);
		assert.equal(result.code, 0, result.stderr);
		const compose = readFileSync(join(deploymentDir(env, "prod"), "compose.yaml"), "utf8");
		assert.match(
			compose,
			/BEECODEAI_SERVER_PUBLIC_URLS: http:\/\/192\.168\.1\.20:9630,http:\/\/100\.64\.0\.10:9630/,
		);
		// 重跑安装器时用户手工加的键要保留。
		assert.equal(readEnvFile(env).PUBLIC_URLS, "http://192.168.1.20:9630,http://100.64.0.10:9630");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("上报排在 Docker 判定与安装之前", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, ["--no-daemon"]);
		assert.equal(result.code, 0, result.stderr);

		// 结构断言：ID 写入 → report_start → Docker 可用性判定（可能代装）。
		// --run-as 的父进程在准备 Docker 之前就发 start；普通路径仍在身份/配置之后、
		// Docker 判定之前发。两者都要求「start 不晚于第一次装包/拉容器」。
		const idWrite = TEMPLATE.indexOf('"BEECODEAI_SERVER_ID=$BEECODEAI_SERVER_ID"');
		const runAsStart = TEMPLATE.indexOf("  STARTED=0\n  report_start\n");
		const plainStart = TEMPLATE.indexOf("  report_start\nfi\n");
		const dockerGate = TEMPLATE.indexOf("if ! docker_usable; then");
		assert.ok(idWrite > 0, "找不到 ID 写入");
		assert.ok(runAsStart > 0, "找不到 --run-as 准备前的 start");
		assert.ok(plainStart > 0, "找不到普通路径的 start");
		assert.ok(dockerGate > runAsStart, "start 必须在 Docker 判定/代装之前");

		// 运行时断言：开始上报在第一次拉起容器之前。
		const log = readLog(env);
		const startIndex = log.findIndex((line) => line.startsWith("BODY ") && line.includes('"containerEngine"'));
		const upIndex = log.findIndex(
			(line) => line.startsWith("docker ") && / (up|pull|image|load)( |$)/.test(line.slice(7) + " "),
		);
		assert.ok(startIndex >= 0, "没有发出开始上报");
		assert.ok(upIndex > startIndex, "开始上报必须在拉起容器/镜像之前");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("失败上报：固定码只发 serverId/code，错误行在联系行之前", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, ["--no-daemon"], { STUB_CONTAINER_STATUS: "unhealthy" });
		assert.equal(result.code, 1);
		assert.equal(startBodies(env).length, 1);

		const ends = endBodies(env);
		assert.equal(ends.length, 1);
		assert.deepEqual(Object.keys(ends[0]).sort(), [...END_FIELDS].sort());
		assert.equal(ends[0].code, "database.start_failed");
		assert.equal(ends[0].message, undefined);
		assert.equal(ends[0].serverId, startBodies(env)[0].serverId);

		const errorLine = result.stderr.indexOf("安装失败：");
		const contactLine = result.stderr.indexOf("联系我们");
		assert.ok(errorLine >= 0, "失败必须打印错误行");
		assert.ok(contactLine > errorLine, "错误行必须排在联系行之前");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("容器启动失败时，失败详情必须带出容器 stderr 日志", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		// 真实 docker 把容器 stderr 原样转发；PostgreSQL 的报错都在 stderr。
		const marker = "there appears to be PostgreSQL data in /var/lib/postgresql";
		const result = await runInstaller(env, ["--no-daemon"], {
			STUB_CONTAINER_STATUS: "unhealthy",
			STUB_CONTAINER_LOGS: marker,
		});
		assert.equal(result.code, 1);
		assert.ok(result.stderr.includes(marker), "容器日志必须进入失败详情：" + result.stderr);
		assert.ok(
			result.stderr.indexOf(marker) < result.stderr.indexOf("安装失败："),
			"容器日志必须排在失败行之前",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("previousBuildId：升级取 liveness 版本，读不到取上次成功版本，首装为 null", async () => {
	const dir = makeDir();
	try {
		const serverId = "0123456789abcdef0123456789abcdef";
		const env = makeEnv(dir);
		seedEnv(env, [
			"DEPLOYMENT=prod",
			"PORT=9630",
			"PUBLIC_URL=http://203.0.113.10:9630",
			"PUBLIC_URL_AUTO=0",
			"PUBLIC_URL_SOURCE=explicit",
			"BEECODEAI_SERVER_ID=" + serverId,
			"INSTALLED_BUILD_ID=build-installed",
		]);

		// 升级：服务端在跑，读 liveness 的版本。
		await runInstaller(env, ["--no-daemon"], {
			STUB_LIVENESS_BODY: '{"service":"beecodeai-server","buildId":"build-live"}',
		});
		assert.equal(startBodies(env).at(-1).previousBuildId, "build-live");
		assert.equal(startBodies(env).at(-1).serverId, serverId);

		// 服务端停着（读不到 health）：用上次完整成功的版本。上一次成功运行会重写
		// INSTALLED_BUILD_ID，这里重新种回旧版本，模拟「装成过旧版、新版升级失败」。
		seedEnv(env, [
			"DEPLOYMENT=prod",
			"PORT=9630",
			"PUBLIC_URL=http://203.0.113.10:9630",
			"PUBLIC_URL_AUTO=0",
			"PUBLIC_URL_SOURCE=explicit",
			"BEECODEAI_SERVER_ID=" + serverId,
			"INSTALLED_BUILD_ID=build-installed",
		]);
		await runInstaller(env, ["--no-daemon"], { STUB_LIVENESS_FAIL: "1" });
		assert.equal(startBodies(env).at(-1).previousBuildId, "build-installed");

		// 首装/失败重试（没有 INSTALLED_BUILD_ID）：null，不能凭空猜。
		rmSync(env.configDir, { recursive: true, force: true });
		seedEnv(env, ["DEPLOYMENT=prod", "PORT=9630", "PUBLIC_URL=http://203.0.113.10:9630", "PUBLIC_URL_AUTO=0"]);
		await runInstaller(env, ["--no-daemon"], { STUB_LIVENESS_FAIL: "1" });
		assert.equal(startBodies(env).at(-1).previousBuildId, null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("以 root 直接运行：installPrivilege=root，全程不调用 sudo", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		writeStub(env.bin, "id", ID_STUB);
		const result = await runInstaller(env, ["--no-daemon"]);
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stderr, /当前以 root 运行/);
		assert.equal(startBodies(env).at(-1).installPrivilege, "root");
		assert.deepEqual(
			readLog(env).filter((line) => line.startsWith("sudo ")),
			[],
			"root 路径不应调用 sudo",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("非 root 且免密 sudo：installPrivilege=sudo", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, ["--no-daemon"], { STUB_SUDO_OK: "1" });
		assert.equal(result.code, 0, result.stderr);
		assert.equal(startBodies(env).at(-1).installPrivilege, "sudo");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("部署代号不一致：本地报错，不上报任何请求", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		seedEnv(env, ["DEPLOYMENT=dev", "BEECODEAI_SERVER_ID=0123456789abcdef0123456789abcdef"]);
		const result = await runInstaller(env, []);
		assert.equal(result.code, 1);
		assert.match(result.stderr, /配置属于另一个部署代号（dev）/);
		assert.match(result.stderr, /联系我们/);
		assert.deepEqual(
			readLog(env).filter((line) => line.includes("/api/install/")),
			[],
			"另一个部署的 ID 不能拿来上报",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("未指定代号且本机只有一个部署：沿用该部署，不新建 prod", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		// CRLF 配置也要能读到代号；离线包解压目录没有配置，不算部署。
		seedDeployment(env, "qa", ["DEPLOYMENT=qa\r"]);
		mkdirSync(deploymentDir(env, "20260101000000-abcdef123456"), { recursive: true });
		const result = await runInstaller(env, ["--no-daemon"]);
		assert.equal(result.code, 0, result.stderr);
		assert.ok(existsSync(join(deploymentDir(env, "qa"), "compose.yaml")), "应沿用 qa");
		assert.equal(existsSync(join(deploymentDir(env, "prod"), "compose.yaml")), false, "不能新建 prod");
		assert.match(readFileSync(join(deploymentDir(env, "qa"), "config", "deploy.env"), "utf8"), /^DEPLOYMENT=qa/m);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("未指定代号且本机有多个部署：失败、列全、不写任何文件", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const prodConfig = seedDeployment(env, "prod", ["DEPLOYMENT=prod"]);
		const qaConfig = seedDeployment(env, "qa", ["DEPLOYMENT=qa"]);
		const beforeProd = readFileSync(join(prodConfig, "deploy.env"), "utf8");
		const beforeQa = readFileSync(join(qaConfig, "deploy.env"), "utf8");
		const filesBefore = readdirSync(env.home, { recursive: true }).sort();
		const result = await runInstaller(env, ["--no-daemon"]);
		assert.equal(result.code, 1);
		assert.match(result.stderr, /本机有多个部署（prod、qa）/);
		assert.match(result.stderr, /请用 --deployment 指定部署代号/);
		assert.deepEqual(
			readLog(env).filter((line) => line.includes("/api/install/")),
			[],
			"多部署失败不能上报",
		);
		assert.equal(readFileSync(join(prodConfig, "deploy.env"), "utf8"), beforeProd, "prod 配置不能变");
		assert.equal(readFileSync(join(qaConfig, "deploy.env"), "utf8"), beforeQa, "qa 配置不能变");
		assert.deepEqual(readdirSync(env.home, { recursive: true }).sort(), filesBefore, "失败路径不能写任何文件");
		assert.equal(existsSync(join(deploymentDir(env, "prod"), "compose.yaml")), false);
		assert.equal(existsSync(join(deploymentDir(env, "qa"), "compose.yaml")), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("空配置的部署目录也计数：首装失败重跑沿用原代号", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		seedDeployment(env, "qa", []);
		const result = await runInstaller(env, ["--no-daemon"]);
		assert.equal(result.code, 0, result.stderr);
		assert.ok(existsSync(join(deploymentDir(env, "qa"), "compose.yaml")), "应沿用 qa");
		assert.equal(existsSync(join(deploymentDir(env, "prod"), "compose.yaml")), false, "不能新建 prod");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("配置代号与目录名不一致的复制目录不计数", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		seedDeployment(env, "prod", ["DEPLOYMENT=prod"]);
		seedDeployment(env, "prod-backup", ["DEPLOYMENT=prod"]);
		const result = await runInstaller(env, ["--no-daemon"]);
		assert.equal(result.code, 0, result.stderr);
		assert.doesNotMatch(result.stderr, /本机有多个部署/);
		assert.ok(existsSync(join(deploymentDir(env, "prod"), "compose.yaml")));
		assert.equal(existsSync(join(deploymentDir(env, "prod-backup"), "compose.yaml")), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});


test("--help 说明省略代号的规则", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, ["--help"]);
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stdout, /本机只有一个已有部署时，省略会沿用它；有多个部署时必须写明/);
		assert.match(result.stdout, /省略 --deployment 时按本机唯一部署继续；有多个部署会直接失败/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("显式 --deployment 不受多部署校验影响", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		seedDeployment(env, "prod", ["DEPLOYMENT=prod"]);
		seedDeployment(env, "qa", ["DEPLOYMENT=qa"]);
		const result = await runInstaller(env, ["--deployment", "qa", "--no-daemon"]);
		assert.equal(result.code, 0, result.stderr);
		assert.ok(existsSync(join(deploymentDir(env, "qa"), "compose.yaml")));
		assert.equal(existsSync(join(deploymentDir(env, "prod"), "compose.yaml")), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("diskFreeGb 量不到时上报 null，不影响安装", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, ["--no-daemon"], { STUB_DF_FAIL: "1" });
		assert.equal(result.code, 0, result.stderr);
		assert.equal(startBodies(env).at(-1).diskFreeGb, null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("WSL 判定：platform=wsl", { skip: process.platform !== "linux" }, async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		// 替身只让 /proc/version 的 microsoft 探测为真，模拟 WSL 内核。
		writeStub(env.bin, "grep", GREP_STUB);
		const result = await runInstaller(env, ["--no-daemon"]);
		assert.equal(result.code, 0, result.stderr);
		assert.equal(startBodies(env).at(-1).platform, "wsl");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Ctrl-C：上报 internal.interrupted 并退出 130", async () => {
	const dir = makeDir();
	let child;
	try {
		const env = makeEnv(dir);
		const childLog = join(dir, "child.log");
		const fd = openSync(childLog, "a");
		child = spawn("bash", [env.script, "--no-daemon"], {
			cwd: env.dir,
			env: { ...env.env, STUB_COMPOSE_UP_SLEEP: "30" },
			detached: true,
			stdio: ["ignore", fd, fd],
		});
		closeSync(fd);
		const logFile = env.env.STUB_LOG;
		const deadline = Date.now() + 15_000;
		// 等安装器阻塞在 compose up 的 sleep 上再发信号：这时主 shell 在等前台子进程，
		// SIGINT 一定进 INT trap。反过来，在 shell 读命令、展开命令替换的瞬间发 SIGINT，
		// bash 会丢掉信号（安装跑完、退出 0）或把命令替换报成没闭合的 ")"（退出 2）——
		// 那是 shell 解析器的竞态，不是安装器的中断处理。
		while (Date.now() < deadline) {
			if (existsSync(logFile) && readFileSync(logFile, "utf8").includes(" up -d --remove-orphans postgres")) break;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		const output = existsSync(childLog) ? readFileSync(childLog, "utf8") : "";
		const calls = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
		assert.ok(
			existsSync(logFile) && calls.includes("/api/install/start"),
			"开始上报没有发生；exit=" + child.exitCode + "；输出：" + output + "；调用：" + calls.slice(0, 800),
		);
		assert.ok(
			calls.includes(" up -d --remove-orphans postgres"),
			"没等到 compose up；exit=" + child.exitCode + "；输出：" + output + "；调用：" + calls.slice(0, 800),
		);
		process.kill(-child.pid, "SIGINT");
		const code = await new Promise((resolve) => child.on("exit", (exitCode, signal) => resolve(exitCode ?? signal)));
		const after = existsSync(childLog) ? readFileSync(childLog, "utf8") : output;
		assert.equal(code, 130, after);
		const interrupted = endBodies(env).find((body) => body.code === "internal.interrupted");
		assert.ok(interrupted, "没有上报中断");
		assert.match(interrupted.message, /用户中断/);
	} finally {
		if (child && child.exitCode === null) {
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {}
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

test("失败码形状：boguscode / config/invalid 兜底成 internal.missing_code", async () => {
	const dir = makeDir();
	try {
		const script = extractFunction("valid_error_code") + "\n" +
			"for c in valid.code internal.missing_code boguscode config/invalid 'config deploy' a.b-c; do\n" +
			"  if valid_error_code \"$c\"; then printf '%s OK\\n' \"$c\"; else printf '%s NO\\n' \"$c\"; fi\n" +
			"done\n";
		const result = await runBash(dir, script);
		assert.equal(result.code, 0, result.stderr);
		assert.deepEqual(result.stdout.trim().split("\n").sort(), [
			"a.b-c NO",
			"boguscode NO",
			"config deploy NO",
			"config/invalid NO",
			"internal.missing_code OK",
			"valid.code OK",
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("start_docker_service 在 root 下不空转", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const script = extractFunction("start_docker_service") + "\n" +
			"SUDO=\"\"\nstart_docker_service\necho RC=$?\n";
		const started = Date.now();
		const result = await runBash(
			dir,
			"export PATH=\"" + env.bin + ":$PATH\"\nexport STUB_LOG=" + env.env.STUB_LOG + "\n" + script,
		);
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stdout, /RC=0/);
		assert.ok(Date.now() - started < 10_000, "root 下不应等满 30 秒");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("无 docker 权限、sudo 免密时，disk_free_gb 量的是 Docker 盘", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const deployRoot = join(dir, "deploy-root");
		const dockerRoot = join(dir, "docker-root");
		mkdirSync(deployRoot);
		mkdirSync(dockerRoot);
		const script = extractFunction("disk_free_gb") + "\n" +
			"ENGINE=docker ENGINE_BIN=docker ENGINE_USABLE=true SUDO=sudo DEPLOY_ROOT='" + deployRoot + "'\n" +
			"disk_free_gb\n";
		const result = await runBash(
			dir,
			"export PATH=\"" + env.bin + ":$PATH\"\nexport STUB_LOG=" + env.env.STUB_LOG + "\nexport STUB_INFO_FAIL=1\nexport STUB_SUDO_OK=1\nexport STUB_DOCKER_ROOT='" + dockerRoot + "'\n" + script,
		);
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stdout.trim(), /^[0-9]+$/);
		const log = readFileSync(env.env.STUB_LOG, "utf8");
		assert.match(log, /sudo -n docker info --format \{\{\.DockerRootDir\}\}/);
		assert.match(log, new RegExp("df -Pk " + dockerRoot));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--install-docker 提前退出：不落盘、不上报", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, ["--install-docker"]);
		assert.equal(result.code, 0, result.stderr);
		assert.equal(existsSync(join(env.configDir, "deploy.env")), false);
		assert.deepEqual(
			readLog(env).filter((line) => line.includes("/api/install/")),
			[],
			"只装 Docker 不上报",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});


test("--run-as：目标用户已能用 Docker 时不装包、不 usermod，直接切", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		writeStub(env.bin, "id", ID_STUB);
		const result = await runInstaller(env, ["--run-as", "tester", "--no-daemon", "--deployment", "e2e45260"]);
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stdout, /跳过准备/);
		assert.deepEqual(readLog(env).filter((line) => line.startsWith("usermod")), [], "用户已能用 Docker，不应加组");
		assert.deepEqual(readLog(env).filter((line) => line.startsWith("apt-get install")), [], "用户已能用 Docker，不应装包");
		assert.ok(readLog(env).some((line) => line.startsWith("sudo -u tester")), "应切到 tester");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--run-as：用户不能用 Docker 时由 root 加组，切用户后继续安装", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		writeStub(env.bin, "id", ID_STUB);
		const granted = join(dir, "granted");
		const result = await runInstaller(env, ["--run-as", "tester", "--no-daemon", "--deployment", "e2e45260"], {
			STUB_USER_DOCKER_FAIL: "1",
			STUB_USER_GRANTED_FILE: granted,
		});
		assert.equal(result.code, 0, result.stderr);
		assert.ok(readLog(env).includes("usermod -aG docker tester"), "应把 tester 加入 docker 组");
		assert.ok(
			existsSync(join(env.home, "deploy", "beecodeai-e2e45260", "config", "deploy.env")),
			"降权后应写出部署配置",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--run-as：没有 systemd 且需要装 Docker → 停在装包前，退出码 4", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		writeStub(env.bin, "id", ID_STUB);
		const psStub = '#!/usr/bin/env bash\nif [ "${1:-}" = "-p" ]; then printf \'init\\n\'; exit 0; fi\nexec /usr/bin/ps "$@"\n';
		writeStub(env.bin, "ps", psStub);
		const granted = join(dir, "granted");
		const result = await runInstaller(
			env,
			["--run-as", "tester", "--no-daemon", "--deployment", "e2e45260"],
			// root 视角也连不上 Docker：才会走到「需要装/启」的判断。
			{ STUB_INFO_FAIL: "1", STUB_USER_DOCKER_FAIL: "1", STUB_USER_GRANTED_FILE: granted },
		);
		assert.equal(result.code, 4, "环境不支持应返回专用退出码 4");
		assert.match(result.stderr, /不能自动安装或启动 Docker/);
		assert.match(result.stderr, /标准 Ubuntu 的 WSL2/);
		// 不装包、不启服务
		const log = readLog(env);
		assert.deepEqual(log.filter((line) => line.startsWith("apt-get install")), [], "不应装包");
		assert.deepEqual(log.filter((line) => line.startsWith("systemctl")), [], "不应启服务");
		// 只留一个 ID，不写成功标记
		const cfg = join(env.home, "deploy", "beecodeai-e2e45260", "config", "deploy.env");
		assert.ok(existsSync(cfg), "应留下只含 ID 的配置");
		const body = readFileSync(cfg, "utf8");
		assert.match(body, /^BEECODEAI_SERVER_ID=/m);
		assert.doesNotMatch(body, /INSTALLED_BUILD_ID/);
		// 失败上报落到了 docker.* 码
		const ends = log.filter((line) => line.includes("/api/install/end"));
		assert.equal(ends.length, 1, "准备阶段失败也应有一对 start/end");
		assert.ok(
			ends.some((line) => line.includes('"code":"docker.not_running"')),
			"已装但起不来应上报 docker.not_running",
		);
		const starts = log.filter((line) => line.includes("/api/install/start"));
		assert.equal(starts.length, 1, "start 应在准备之前发出");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--run-as：非法部署代号早失败，不写配置、不动 Docker", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		writeStub(env.bin, "id", ID_STUB);
		const result = await runInstaller(env, [
			"--run-as",
			"tester",
			"--no-daemon",
			"--deployment",
			"Bad_Code",
		]);
		assert.equal(result.code, 1, "非法代号按普通失败退出");
		assert.match(result.stderr, /非法的部署代号/);
		const log = readLog(env);
		assert.deepEqual(log.filter((line) => line.startsWith("sudo -u tester")), [], "不应写配置");
		assert.deepEqual(log.filter((line) => line.startsWith("apt-get")), [], "不应动 Docker");
		assert.equal(existsSync(join(env.home, "deploy")), false, "不应创建部署目录");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--run-as：部署代号超过 31 字符也早失败（与主流程同一规则）", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		writeStub(env.bin, "id", ID_STUB);
		const longCode = "a".repeat(32);
		const result = await runInstaller(env, [
			"--run-as",
			"tester",
			"--no-daemon",
			"--deployment",
			longCode,
		]);
		assert.equal(result.code, 1, "超长代号按普通失败退出");
		assert.match(result.stderr, /部署代号太长/);
		const log = readLog(env);
		assert.deepEqual(log.filter((line) => line.startsWith("sudo -u tester")), [], "不应写配置");
		assert.equal(existsSync(join(env.home, "deploy")), false, "不应创建部署目录");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--run-as：没有 systemd 但 Docker 已在跑、只缺 Compose → 补插件继续，不误停", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		writeStub(env.bin, "id", ID_STUB);
		const psStub = '#!/usr/bin/env bash\nif [ "${1:-}" = "-p" ]; then printf \'init\\n\'; exit 0; fi\nexec /usr/bin/ps "$@"\n';
		writeStub(env.bin, "ps", psStub);
		const result = await runInstaller(
			env,
			["--run-as", "tester", "--no-daemon", "--deployment", "e2e45260"],
			{
				// Docker 连得上（root 与目标用户都能 info），但缺 Compose。
				STUB_COMPOSE_MISSING: "1",
				STUB_USER_DOCKER_FAIL: "1",
				STUB_USER_GRANTED_FILE: join(dir, "granted"),
			},
		);
		assert.notEqual(result.code, 4, "只缺 Compose 不该停在「环境不支持」");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--run-as：有 systemd 时正常装完，只发一对上报", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		writeStub(env.bin, "id", ID_STUB);
		const psStub = '#!/usr/bin/env bash\nif [ "${1:-}" = "-p" ]; then printf \'systemd\\n\'; exit 0; fi\nexec /usr/bin/ps "$@"\n';
		writeStub(env.bin, "ps", psStub);
		const result = await runInstaller(env, [
			"--run-as",
			"tester",
			"--no-daemon",
			"--deployment",
			"e2e45260",
		]);
		assert.equal(result.code, 0, result.stderr);
		const log = readLog(env);
		const starts = log.filter((line) => line.includes("/api/install/start"));
		const ends = log.filter((line) => line.includes("/api/install/end"));
		assert.equal(starts.length, 1, "一次安装只发一条 start");
		assert.equal(ends.length, 1, "一次安装只发一条 end");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--run-as：没有 docker 组时跳过授权，不报加组失败", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		writeStub(env.bin, "id", ID_STUB);
		const result = await runInstaller(env, ["--run-as", "tester", "--no-daemon", "--deployment", "e2e45260"], {
			STUB_USER_DOCKER_FAIL: "1",
			STUB_NO_DOCKER_GROUP: "1",
		});
		assert.notEqual(result.code, 0);
		assert.doesNotMatch(result.stderr, /加入 docker 组失败/);
		assert.deepEqual(readLog(env).filter((line) => line.startsWith("usermod")), [], "没有 docker 组时不应调 usermod");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--run-as 优先于 SUDO_USER 自动降权", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		writeStub(env.bin, "id", ID_STUB);
		const result = await runInstaller(env, ["--run-as", "tester", "--no-daemon", "--deployment", "e2e45260"], { SUDO_USER: "bob" });
		assert.equal(result.code, 0, result.stderr);
		assert.ok(readLog(env).some((line) => line.startsWith("sudo -u tester")), "应切到 tester");
		assert.ok(!readLog(env).some((line) => line.startsWith("sudo -u bob")), "不能被 SUDO_USER 先降权");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--run-as root：不切换、打印 root 警告", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		writeStub(env.bin, "id", ID_STUB);
		const result = await runInstaller(env, ["--run-as", "root", "--no-daemon"]);
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stderr, /当前以 root 运行/);
		assert.ok(!readLog(env).some((line) => line.startsWith("sudo -u root")), "root 不需要切换");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--run-as 非 root 且用户不一致：报错", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, ["--run-as", "root", "--no-daemon"]);
		assert.equal(result.code, 1);
		assert.match(result.stderr, /需要以 root 运行/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--run-as 接受系统里已有的大写/点号用户名", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		writeStub(env.bin, "id", ID_STUB);
		// 字符集不作白名单：系统认可（id -u 查得到）就应放行。
		const result = await runInstaller(
			env,
			["--run-as", "John.Doe", "--no-daemon", "--deployment", "e2e45999"],
			{ STUB_KNOWN_USER: "John.Doe" },
		);
		assert.equal(result.code, 0, result.stderr);
		assert.ok(
			readLog(env).some((line) => line.startsWith("sudo -u John.Doe")),
			"应按该用户执行",
		);
		assert.equal(startBodies(env).length, 1, "start 只发一条");
		assert.equal(endBodies(env).at(-1).code, "success");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--run-as 以 - 开头：拒绝，不发 start", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		writeStub(env.bin, "id", ID_STUB);
		const result = await runInstaller(env, ["--run-as", "-x", "--no-daemon"], {
			STUB_KNOWN_USER: "-x",
		});
		assert.equal(result.code, 1);
		assert.match(result.stderr, /不能以 - 开头/);
		assert.equal(startBodies(env).length, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--run-as 用户不存在：config.invalid_user", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		writeStub(env.bin, "id", ID_STUB);
		const result = await runInstaller(env, ["--run-as", "nosuch", "--no-daemon"]);
		assert.equal(result.code, 1);
		assert.match(result.stderr, /用户不存在：nosuch/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--run-as 与 --install-docker 互斥", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, ["--run-as", "tester", "--install-docker"]);
		assert.equal(result.code, 1);
		assert.match(result.stderr, /不能与 --install-docker 一起用/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--run-as 有 Docker 命令但起不来：不装包，给启动提示", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		writeStub(env.bin, "id", ID_STUB);
		writeStub(env.bin, "sleep", "#!/usr/bin/env bash\nexit 0\n");
		const result = await runInstaller(env, ["--run-as", "tester", "--no-daemon", "--deployment", "e2e45260"], {
			STUB_USER_DOCKER_FAIL: "1",
			STUB_INFO_FAIL: "1",
		});
		assert.equal(result.code, 1);
		assert.match(result.stderr, /先启动 Docker/);
		assert.deepEqual(readLog(env).filter((line) => line.startsWith("apt-get install")), [], "引擎起不来时不能装包");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--run-as 加组失败：docker.install_failed", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		writeStub(env.bin, "id", ID_STUB);
		const result = await runInstaller(env, ["--run-as", "tester", "--no-daemon", "--deployment", "e2e45260"], {
			STUB_USER_DOCKER_FAIL: "1",
			STUB_USERMOD_FAIL: "1",
		});
		assert.equal(result.code, 1);
		assert.match(result.stderr, /加入 docker 组失败/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--deploy-stage 单独使用：拒绝，不发 start/end", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		writeStub(env.bin, "id", ID_STUB);
		const result = await runInstaller(env, ["--deploy-stage", "--no-daemon"]);
		assert.notEqual(result.code, 0);
		assert.match(result.stderr, /内部参数/);
		assert.equal(startBodies(env).length, 0);
		assert.equal(endBodies(env).length, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--deploy-stage：部署段的早期失败也发真实 end，不重发 start", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		writeStub(env.bin, "id", ID_STUB);
		// root 段已发过 start，并把固定 ID 写进了配置；这里模拟部署段自己遇到非法端口。
		seedDeployment(env, "e2e45260", ["DEPLOYMENT=e2e45260", "BEECODEAI_SERVER_ID=0123456789abcdef0123456789abcdef"]);
		const result = await runInstaller(
			env,
			["--run-as", "tester", "--deploy-stage", "--no-daemon", "--deployment", "e2e45260", "--port", "99999"],
			{ STUB_AS_USER: "tester" },
		);
		assert.equal(result.code, 1);
		assert.equal(startBodies(env).length, 0, "部署段不能重发 start");
		const ends = endBodies(env);
		assert.equal(ends.length, 1, "恰好一条 end");
		assert.equal(ends[0].code, "config.invalid_port");
		assert.equal(ends[0].serverId, "0123456789abcdef0123456789abcdef");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--run-as 交接失败：客户端拿到非零退出，不补发 end", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		writeStub(env.bin, "id", ID_STUB);
		const result = await runInstaller(env, ["--run-as", "tester", "--no-daemon", "--deployment", "e2e45260"], {
			STUB_SUDO_FAIL_STAGE: "1",
		});
		assert.notEqual(result.code, 0);
		assert.equal(startBodies(env).length, 1, "start 只发一条");
		assert.equal(endBodies(env).length, 0, "交接没拉起来时不补发 end");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("显式地址改端口后 publicUrlSource 仍是 explicit", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		seedEnv(env, ["DEPLOYMENT=prod", "PORT=9630", "PUBLIC_URL=http://203.0.113.10:9630", "PUBLIC_URL_AUTO=0"]);
		const result = await runInstaller(env, ["--no-daemon", "--port", "9731"]);
		assert.equal(result.code, 0, result.stderr);
		assert.equal(startBodies(env).at(-1).publicUrlSource, "explicit");
		assert.equal(readEnvFile(env).PUBLIC_URL_SOURCE, "explicit");
		assert.match(result.stdout, /访问地址 {2}http:\/\/203\.0\.113\.10:9630/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("引导脚本下载失败：文案给的是 127.0.0.1，不是公网地址", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, [], {
			STUB_METADATA_IP: "203.0.113.10",
			STUB_INSTALL_SH_FAIL: "1",
		});
		assert.equal(result.code, 2);
		assert.match(result.stderr, /无法下载 http:\/\/127\.0\.0\.1:9630\/install\.sh/);
		assert.doesNotMatch(result.stderr, /无法下载 http:\/\/203\.0\.113\.10/);
		const failed = endBodies(env).find((body) => body.code === "daemon.bootstrap_failed");
		assert.ok(failed, "没有上报接入器失败");
		assert.match(failed.message, /无法下载/);
		assert.match(result.stderr, /联系我们/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("信号退出：on_exit 先清理临时源，再上报中断", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const apt = join(dir, "apt-tmp.list");
		const dnf = join(dir, "dnf-tmp");
		mkdirSync(dnf);
		writeFileSync(apt, "deb http://example.test stable main\n");
		const script = [
			extractFunction("cleanup_temp_sources"),
			extractFunction("on_exit"),
			"report_failure() { printf 'REPORT %s\n' \"$1\"; }",
			"APT_TMP_SOURCE='" + apt + "'",
			"DNF_TMP_REPODIR='" + dnf + "'",
			"REPORTED=0",
			"SUCCESS=0",
			"set +e",
			"( exit 130 )",
			"on_exit",
			"printf 'APT_LEFT=%s DNF_LEFT=%s\n' \"$( [ -e '" + apt + "' ] && echo yes || echo no )\" \"$( [ -e '" + dnf + "' ] && echo yes || echo no )\"",
		].join("\n");
		const result = await runBash(dir, script);
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stdout, /REPORT internal\.interrupted/);
		assert.match(result.stdout, /APT_LEFT=no DNF_LEFT=no/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("docker-ce 仓库映射：四个发行版与 el 派生版", async () => {
	const dir = makeDir();
	try {
		const cases = [
			["fedora", "41", "platform:f41", "", "fedora 41"],
			["fedora", "rawhide", "", "", ""],
			["centos", "7", "", "rhel fedora", "centos 7"],
			["alinux", "3", "platform:al8", "rhel fedora centos", "centos 8"],
			["tencentos", "3.3", "platform:el8", "", "centos 8"],
			["rocky", "9.8", "platform:el9", "rhel centos fedora", "centos 9"],
			["rhel", "9", "platform:el9", "fedora", "rhel 9"],
			["rhel", "7.9", "platform:el7", "", ""],
			["anolis", "8.8", "platform:an8", "rhel centos fedora", "centos 8"],
			["ubuntu", "24.04", "platform:ubuntu", "", ""],
			["opensuse-leap", "15.5", "", "suse", ""],
			["ultramarine", "41", "", "fedora", ""],
		];
		const script = [
			extractFunction("docker_ce_repo_base"),
			...cases.map(
				(c) => "printf '%s\\n' \"$(docker_ce_repo_base '" + c[0] + "' '" + c[1] + "' '" + c[2] + "' '" + c[3] + "')\"",
			),
		].join("\n");
		const result = await runBash(dir, script);
		assert.equal(result.code, 0, result.stderr);
		assert.deepEqual(
			result.stdout.replace(/\n$/, "").split("\n"),
			cases.map((c) => c[4]),
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("不支持的发行版：给官方安装入口与 podman 备选，不猜命令", async () => {
	const dir = makeDir();
	try {
		const script = [
			extractFunction("unsupported_autoinstall"),
			'fail() { printf "FAIL %s %s\\n" "$1" "$2"; exit 0; }',
			'unsupported_autoinstall "" opensuse-leap 15.5',
		].join("\n");
		const result = await runBash(dir, script);
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stdout, /FAIL docker\.autoinstall_unsupported/);
		assert.match(result.stdout, /https:\/\/docs\.docker\.com\/engine\/install\//);
		assert.match(result.stdout, /opensuse-leap 15\.5/);
		const plugin = await runBash(dir, [
			extractFunction("unsupported_autoinstall"),
			'fail() { printf "FAIL %s %s\\n" "$1" "$2"; exit 0; }',
			'unsupported_autoinstall plugin ubuntu 24.04',
		].join("\n"));
		assert.match(plugin.stdout, /FAIL docker\.compose_missing/);
		assert.doesNotMatch(plugin.stdout, /autoinstall_unsupported/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("pkg_run：真实锁文案（yum/dnf4）有界重试；包管理器在跑时不启动命令", async () => {
	const dir = makeDir();
	try {
		const attempts = join(dir, "attempts");
		const stub = join(dir, "pkg-stub");
		writeFileSync(
			stub,
			[
				"#!/usr/bin/env bash",
				'echo "$1" >>"' + attempts + '"',
				'if [ "$1" = "flaky" ]; then',
				'  n=$(wc -l <"' + attempts + '")',
				'  [ "$n" -ge 2 ] && exit 0',
				'  echo "metadata already locked by 1234" >&2',
				'  exit 1',
				"fi",
				'echo "Existing lock /var/run/yum.pid: another copy is running as pid 5455." >&2',
				'echo "Another app is currently holding the yum lock; exiting as configured by exit_on_lock" >&2',
				"exit 1",
			].join("\n"),
		);
		chmodSync(stub, 0o755);
		const script = [
			extractFunction("pkg_run"),
			extractFunction("pkg_lock_hit"),
			extractFunction("pkg_busy"),
			'warn() { printf "WARN %s\\n" "$*" >&2; }',
			"sleep() { :; }",
			'PKG_LOG=""',
			"pgrep() { return 1; }",
			'pkg_run "' + stub + '" flaky; printf "flaky=%s attempts=%s\\n" "$?" "$(wc -l <"' + attempts + '")"',
			': >"' + attempts + '"',
			'pkg_run "' + stub + '" locked; printf "locked=%s attempts=%s\\n" "$?" "$(wc -l <"' + attempts + '")"',
			': >"' + attempts + '"',
			'PKG_LOG=""',
			"pgrep() { return 0; }",
			'pkg_run "' + stub + '" busy; printf "busy=%s attempts=%s\\n" "$?" "$(wc -l <"' + attempts + '")"',
			'head -1 "$PKG_LOG"',
		].join("\n");
		const result = await runBash(dir, script);
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stdout, /flaky=0 attempts=2/);
		assert.match(result.stdout, /locked=1 attempts=3/);
		// 包管理器在跑时一次也不调用，重试 2 次后失败，并留下自己的说明行
		assert.match(result.stdout, /busy=1 attempts=0/);
		assert.match(result.stdout, /another package manager is running/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("pkg_fail：锁 / podman-docker 冲突 / 网络各自给对的码，其它保留真实输出", async () => {
	const dir = makeDir();
	try {
		const cases = [
			["Existing lock /var/run/yum.pid: another copy is running as pid 5455.", "docker.install_failed", /包管理器被占用/, null],
			["metadata already locked by 4416", "docker.install_failed", /包管理器被占用/, null],
			["package docker-ce-3:26.1.3-1.el8.x86_64 conflicts with docker provided by podman-docker-3.5.1-1.el8.noarch", "docker.install_failed", /podman-docker 冲突/, null],
			// 其它包冲突不能归因成 podman-docker
			["package docker-ce conflicts with containerd provided by containerd-1.6.32-1.el8", "docker.install_failed", /安装 docker-ce 失败/, /podman-docker 冲突/],
			["Cannot download docker-ce: Connection refused", "docker.repo_unreachable", /网络或镜像不可达/, null],
			["error: nothing provides libc.so.6", "docker.install_failed", /安装 docker-ce 失败/, null],
		];
		for (const [logText, code, expect, notExpect] of cases) {
			const logFile = join(dir, "pkg.log");
			writeFileSync(logFile, logText + "\n");
			const script = [
				extractFunction("pkg_lock_hit"),
				extractFunction("pkg_fail"),
				'PKG_LOG="' + logFile + '"',
				'fail() { printf "FAIL %s %s\\n" "$1" "$2"; exit 0; }',
				'pkg_fail docker.install_failed "安装 docker-ce"',
			].join("\n");
			const result = await runBash(dir, script);
			assert.equal(result.code, 0, result.stderr);
			assert.match(result.stdout, new RegExp("FAIL " + code.replace(".", "\\.")), logText);
			assert.match(result.stdout, expect, logText);
			if (notExpect) assert.doesNotMatch(result.stdout, notExpect, logText);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("apt 首次索引撞锁：不切备用镜像，按锁冲突收口", { skip: process.platform !== "linux" }, async () => {
	const dir = makeDir();
	try {
		const result = await runInstallDockerApt(dir, "lock-update");
		assert.equal(result.code, 9, result.stderr);
		assert.match(result.stderr, /包管理器被占用，20 秒后重试/);
		assert.match(result.stderr, /FAIL docker\.install_failed 包管理器被占用（等锁超时）/, result.stderr);
		assert.doesNotMatch(result.stderr, /系统软件源较慢/, result.stderr);
		assert.equal(countAptCalls(result.calls, "update"), 3, "锁冲突要有界重试");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("apt 前置包撞锁：按锁冲突收口，不报网络", { skip: process.platform !== "linux" }, async () => {
	const dir = makeDir();
	try {
		const result = await runInstallDockerApt(dir, "lock-install");
		assert.equal(result.code, 9, result.stderr);
		assert.match(result.stderr, /FAIL docker\.install_failed 包管理器被占用（等锁超时）/, result.stderr);
		assert.doesNotMatch(result.stderr, /检查网络|改用备用镜像/, result.stderr);
		assert.equal(countAptCalls(result.calls, "install"), 3, "前置包撞锁也要有界重试");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("apt 签名、依赖和本地安装失败保留原错误，不切源", { skip: process.platform !== "linux" }, async () => {
	for (const [failure, message] of [
		["bad-signature", /BADSIG/],
		["broken-deps", /Unmet dependencies/],
		["local-install", /Download is disabled/],
	]) {
		const dir = makeDir();
		try {
			const result = await runInstallDockerApt(dir, failure);
			assert.equal(result.code, 9, result.stderr);
			assert.match(result.stderr, message);
			assert.doesNotMatch(result.stderr, /切换到/);
			assert.equal(countAptCalls(result.calls, "update"), 1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("apt 临时公钥在 umask 077 和私有 TMPDIR 下仍可供 _apt 读取", { skip: process.platform !== "linux" }, async () => {
	const dir = makeDir();
	try {
		const result = await runBash(dir, [
			"set -euo pipefail",
			"umask 077",
			'export TMPDIR="$PWD"',
			INSTALL_DOCKER,
			"trap cleanup_temp_sources EXIT",
			"fail() { exit 9; }",
			"log() { :; }",
			"apt_docker_key() { :; }",
			'gpg() { touch "$APT_PARTS/docker.gpg"; }',
			"apt_install_packages() {",
			'  [ -n "$docker_repo" ] || return 0',
			'  [ "${APT_PARTS%/*}" = /tmp ]',
			'  stat -c %a "$APT_PARTS" "$APT_PARTS/docker.gpg"',
			"  exit 0",
			"}",
			"install_docker_apt",
		].join("\n"));
		assert.equal(result.code, 0, result.stderr);
		assert.equal(result.stdout.trim(), "755\n644");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("apt 窗口按缓存增量计算，已完成包和断点不重复计数", { skip: process.platform !== "linux" }, async () => {
	const dir = makeDir();
	try {
		const script = [
			"set -eo pipefail",
			"SUDO=",
			extractFunction("apt_archive_bytes"),
			extractFunction("apt_window_slow"),
			"mkdir partial",
			"truncate -s 5000000 old.deb",
			"truncate -s 3000000 partial/new.deb",
			"start=$(apt_archive_bytes .)",
			"mv partial/new.deb new.deb",
			"truncate -s 10000000 partial/more.deb",
			"middle=$(apt_archive_bytes .)",
			"truncate -s 19999999 partial/more.deb",
			"end=$(apt_archive_bytes .)",
			'echo "$start $middle $end"',
			'if apt_window_slow "$start" "$middle"; then exit 2; fi',
			'apt_window_slow "$middle" "$end"',
		].join("\n");
		const result = await runBash(dir, script);
		assert.equal(result.code, 0, result.stderr);
		assert.equal(result.stdout.trim(), "8000000 18000000 27999999");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("apt 网络失败仍切备用镜像，失败文案指向系统软件源", { skip: process.platform !== "linux" }, async () => {
	const dir = makeDir();
	try {
		const result = await runInstallDockerApt(dir, "net-update");
		assert.equal(result.code, 9, result.stderr);
		assert.match(result.stderr, /切换到中科大镜像[\s\S]*切换到腾讯云镜像/, result.stderr);
		assert.match(result.stderr, /FAIL docker\.repo_unreachable 更新备用系统软件源 失败（网络或镜像不可达）/, result.stderr);
		assert.doesNotMatch(result.stderr, /docker-ce 源/, result.stderr);
		assert.equal(countAptCalls(result.calls, "update"), 3, "系统、中科大、腾讯各一次");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("容器没有 healthcheck（旧版 podman-compose）：running 时用服务端就绪接口判断", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, [], { STUB_ENGINE: "podman", STUB_CONTAINER_STATUS: "running" });
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stdout, /BeeCodeAI Server 就绪/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("podman 壳 + provider：按 podman 承载，上报 podman 与 provider 版本", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, [], { STUB_ENGINE: "podman" });
		assert.equal(result.code, 0, result.stderr);
		if (process.getuid?.() !== 0) assert.match(result.stderr, /rootless podman/);
		const start = startBodies(env).at(-1);
		assert.equal(start.containerEngine, "podman");
		assert.equal(start.containerEngineVersion, "4.9.4");
		assert.equal(start.containerComposeVersion, "1.0.6");
		assert.equal(start.containerEngineUsable, true);
		const compose = readFileSync(join(env.home, "deploy", "beecodeai-prod", "compose.yaml"), "utf8");
		assert.match(compose, /restart: always/, "podman 下必须用 always，否则开机不会被拉起");
		assert.doesNotMatch(compose, /^\s*memswap_limit:/m, "podman 不支持 memswap_limit");
		assert.match(compose, /podman 不支持 memswap_limit/, "要留一行说明为什么没有 swap 上限");
		assert.match(compose, /resources:/, "资源上限要保留");
		assert.match(readLog(env).join("\n"), /podman compose -f .* up -d --remove-orphans/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("podman 壳缺 provider：docker.compose_missing，给可执行命令且不自动装", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, [], { STUB_ENGINE: "podman", STUB_COMPOSE_MISSING: "1" });
		assert.equal(result.code, 1);
		const start = startBodies(env).at(-1);
		assert.equal(start.containerEngine, "podman");
		assert.equal(start.containerComposeVersion, null);
		assert.equal(endBodies(env).at(-1).code, "docker.compose_missing");
		assert.match(result.stderr, /podman compose 不可用/);
		assert.match(result.stderr, /dnf install -y podman-compose/);
		assert.match(result.stderr, /podman-docker/);
		assert.doesNotMatch(readLog(env).join("\n"), /^(apt-get|dnf|yum) /m, "podman 缺 provider 时不该自动装包");
		assert.match(result.stderr, /联系我们/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("有 Docker 但缺 Compose v2：usable=true、compose=null、docker.compose_missing", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, [], { STUB_COMPOSE_MISSING: "1" });
		assert.equal(result.code, 1);
		const start = startBodies(env).at(-1);
		assert.equal(start.containerEngine, "docker");
		assert.equal(start.containerEngineUsable, true);
		assert.equal(start.containerComposeVersion, null);
		assert.equal(endBodies(env).at(-1).code, "docker.compose_missing");
		assert.equal(endBodies(env).at(-1).message, undefined);
		assert.match(readLog(env).join("\n"), /apt-get update/, "缺插件时应尝试补装");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("服务端访问不到：server.unreachable + 退出码 1 + 联系行", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		// 等就绪时 health 必须正常（否则会先在 ready_timeout 失败）；到接入器阶段才不可达。
		const result = await runInstaller(env, [], { STUB_HEALTH_FAIL_AFTER: "1" });
		assert.equal(result.code, 1);
		assert.equal(endBodies(env).at(-1).code, "server.unreachable");
		assert.equal(endBodies(env).at(-1).message, undefined);
		assert.match(result.stderr, /联系我们/);
		assert.match(result.stdout, /127\.0\.0\.1:9630/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("接入器装好但没运行：daemon.not_running + 退出码 2 + 联系行", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, [], { STUB_SYSTEMCTL_INACTIVE: "1" });
		assert.equal(result.code, 2);
		const ends = endBodies(env);
		assert.equal(ends.length, 1);
		assert.equal(ends[0].code, "daemon.not_running");
		assert.equal(ends[0].message, undefined);
		assert.ok(!ends.some((body) => body.code === "success"), "接入器失败不能先发 success");
		assert.match(result.stderr, /联系我们/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});


test("Docker 数据目录普通用户读不到：有免密 sudo 时仍能量到真实磁盘", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const deployRoot = join(dir, "deploy-root");
		const dockerRoot = join(dir, "docker-root");
		mkdirSync(deployRoot);
		mkdirSync(dockerRoot);
		const script = extractFunction("disk_free_gb") + "\n" +
			"ENGINE=docker ENGINE_BIN=docker ENGINE_USABLE=true SUDO=sudo DEPLOY_ROOT='" + deployRoot + "'\n" +
			"disk_free_gb\n";
		const result = await runBash(
			dir,
			"export PATH=\"" + env.bin + ":$PATH\"\nexport STUB_LOG=" + env.env.STUB_LOG + "\nexport STUB_DF_DENY=1\nexport STUB_SUDO_OK=1\nexport STUB_DOCKER_ROOT='" + dockerRoot + "'\n" + script,
		);
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stdout.trim(), /^[0-9]+$/);
		const log = readFileSync(env.env.STUB_LOG, "utf8");
		assert.match(log, new RegExp("sudo -n df -Pk " + dockerRoot));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("start 云端 displayMessage 打印在准备镜像之前", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, ["--no-daemon"], {
			STUB_START_BODY: '{"displayMessage":"云端开始提示"}',
		});
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stdout, /云端开始提示/);
		const message = result.stdout.indexOf("云端开始提示");
		const images = result.stdout.indexOf("准备镜像…");
		assert.ok(images >= 0 && message >= 0 && message < images, "开始提示必须在准备镜像之前");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("start 非法 JSON：用本地默认开始提示", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, ["--no-daemon"], { STUB_START_BODY: "not json" });
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stdout, /正在安装。遇到问题：访问 https:\/\/code\.ezboti\.com\/ 联系我们/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("end 成功文案替换结果页标题，下面内容不变", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, ["--no-daemon"], {
			STUB_END_BODY: '{"displayMessage":"云端成功提示"}',
		});
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stdout, /云端成功提示/);
		assert.doesNotMatch(result.stdout, /安装完成/);
		assert.ok(result.stdout.indexOf("云端成功提示") < result.stdout.indexOf("访问地址"));
		assert.equal(endBodies(env).at(-1).code, "success");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("end 失败文案替代本地联系行，顺序在错误行之后", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, ["--no-daemon"], {
			STUB_CONTAINER_STATUS: "unhealthy",
			STUB_END_BODY: '{"displayMessage":"云端失败提示"}',
		});
		assert.equal(result.code, 1);
		assert.match(result.stderr, /云端失败提示/);
		assert.doesNotMatch(result.stderr, /联系我们/);
		assert.ok(result.stderr.indexOf("云端失败提示") > result.stderr.indexOf("安装失败："));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("end 请求失败：回落到本地联系行", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, ["--no-daemon"], {
			STUB_CONTAINER_STATUS: "unhealthy",
			STUB_END_FAIL: "1",
		});
		assert.equal(result.code, 1);
		assert.match(result.stderr, /联系我们/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("start/end 上报带 content-type 与 10 秒超时", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, ["--no-daemon"]);
		assert.equal(result.code, 0, result.stderr);
		const log = readLog(env);
		for (const path of ["/api/install/start", "/api/install/end"]) {
			const line = log.find((entry) => entry.startsWith("curl ") && entry.includes(path));
			assert.ok(line, "没有找到 " + path + " 请求");
			assert.match(line, /content-type: application\/json/i);
			assert.match(line, /--max-time 10( |$)/);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("start 之前失败：不发任何 start/end", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		seedEnv(env, ["DEPLOYMENT=prod", "BEECODEAI_SERVER_ID=0123456789abcdef0123456789abcdef"]);
		const result = await runInstaller(env, ["--port", "70000"]);
		assert.equal(result.code, 1);
		assert.match(result.stderr, /端口超出范围/);
		assert.deepEqual(
			readLog(env).filter((line) => line.includes("/api/install/")),
			[],
			"start 之前失败不应上报",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("images.pull_failed：docker 原始错误进 message 和 stderr", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, [], {
			STUB_IMAGE_PRESENT: "0",
			STUB_PULL_FAIL: "1",
		});
		assert.equal(result.code, 1);
		const ends = endBodies(env);
		assert.equal(ends.length, 1);
		assert.equal(ends[0].code, "images.pull_failed");
		assert.match(ends[0].message, /pull access denied/);
		assert.match(result.stderr, /pull access denied/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("images.import_failed：docker 原始错误进 message 和 stderr", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const archDir = join(dir, "images", "amd64");
		mkdirSync(archDir, { recursive: true });
		writeFileSync(join(archDir, "beecodeai-server.docker"), "x");
		writeFileSync(join(archDir, "postgres-17.docker"), "x");
		const result = await runInstaller(env, [], {
			STUB_IMAGE_PRESENT: "0",
			STUB_LOAD_FAIL: "1",
		});
		assert.equal(result.code, 1);
		const ends = endBodies(env);
		assert.equal(ends.length, 1);
		assert.equal(ends[0].code, "images.import_failed");
		assert.match(ends[0].message, /load failed/);
		assert.match(result.stderr, /load failed/);
		assert.match(result.stderr, /导入 PostgreSQL 镜像失败/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("daemon.bootstrap_failed：引导脚本原始输出进 message，且不发 success", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, [], {
			STUB_INSTALL_SH_BODY: '#!/usr/bin/env bash\necho "bootstrap failed: sha mismatch" >&2\nexit 1',
		});
		assert.equal(result.code, 2);
		assert.match(result.stdout, /bootstrap failed: sha mismatch/);
		const ends = endBodies(env);
		assert.equal(ends.length, 1);
		assert.equal(ends[0].code, "daemon.bootstrap_failed");
		assert.match(ends[0].message, /bootstrap failed: sha mismatch/);
		assert.ok(!ends.some((body) => body.code === "success"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("server.ready_timeout：healthy / starting 也要探测 health，超时带 state/error", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const script = [
			INCLUDES["# __INCLUDE_JSON_LIB__"],
			INCLUDES["# __INCLUDE_REPORT__"],
			"export BEECODEAI_SERVER_ID=srv-health",
			"export STARTED=1",
			"export INSTALL_API_ORIGIN=http://site.test",
			"export SITE_URL=http://site.test",
			"export FAIL_EXIT_CODE=1",
			extractFunction("server_http_ready"),
			extractFunction("wait_ready"),
			'docker_() { command docker "$@"; }',
			'curl_local() { curl --noproxy "*" "$@"; }',
			"wait_ready beecodeai-server-prod 4 server",
		].join("\n");
		for (const status of ["healthy", "starting"]) {
			rmSync(env.env.STUB_LOG, { force: true });
			const result = await runBash(
				dir,
				'export PATH="' + env.bin + ':$PATH"\n' +
					'export STUB_LOG="' + env.env.STUB_LOG + '"\n' +
					"export STUB_CONTAINER_STATUS=" + status + "\n" +
					'export STUB_HEALTH_BODY=\'{"ready":false,"state":"initialization_failed","error":"bootstrap_failed"}\'\n' +
					script,
			);
			assert.equal(result.code, 1, status);
			assert.match(result.stderr, /服务端健康状态：/, "本机仍要打出完整 health body：" + status);
			const ends = endBodies(env);
			assert.equal(ends.length, 1, status);
			assert.equal(ends[0].code, "server.ready_timeout");
			assert.equal(ends[0].message, "state=initialization_failed error=bootstrap_failed", status);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("server.ready_timeout：最后一次探测没响应时带 last_state，不把旧状态当成当前 state", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const calls = join(dir, "health-calls.txt");
		const script = [
			INCLUDES["# __INCLUDE_JSON_LIB__"],
			INCLUDES["# __INCLUDE_REPORT__"],
			"export BEECODEAI_SERVER_ID=srv-health",
			"export STARTED=1",
			"export INSTALL_API_ORIGIN=http://site.test",
			"export SITE_URL=http://site.test",
			"export FAIL_EXIT_CODE=1",
			'HEALTH_CALLS="' + calls + '"',
			': > "$HEALTH_CALLS"',
			extractFunction("server_http_ready"),
			extractFunction("wait_ready"),
			'docker_() { command docker "$@"; }',
			"curl_local() {",
			"  local n",
			'  n=$(cat "$HEALTH_CALLS")',
			"  n=$((n + 1))",
			'  printf "%s" "$n" > "$HEALTH_CALLS"',
			'  if [ "$n" -eq 1 ]; then',
			'    printf \'{"ready":false,"state":"database_unavailable","error":"auth_failed"}\'',
			"    return 0",
			"  fi",
			"  return 22",
			"}",
			"wait_ready beecodeai-server-prod 4 server",
		].join("\n");
		const result = await runBash(
			dir,
			'export PATH="' + env.bin + ':$PATH"\n' +
				'export STUB_LOG="' + env.env.STUB_LOG + '"\n' +
				"export STUB_CONTAINER_STATUS=healthy\n" +
				script,
		);
		assert.equal(result.code, 1);
		assert.match(result.stderr, /服务端健康状态：/, "保留的超时前状态仍要打给本机看");
		const ends = endBodies(env);
		assert.equal(ends.length, 1);
		assert.equal(ends[0].code, "server.ready_timeout");
		assert.equal(
			ends[0].message,
			"state=unreachable last_state=database_unavailable last_error=auth_failed",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("health 摘要：没响应写 unreachable，没有 error 只带 state，server 三个失败码同口径", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const base = [
			INCLUDES["# __INCLUDE_JSON_LIB__"],
			INCLUDES["# __INCLUDE_REPORT__"],
			"export BEECODEAI_SERVER_ID=srv-health",
			"export STARTED=1",
			"export INSTALL_API_ORIGIN=http://site.test",
			"export SITE_URL=http://site.test",
			"export FAIL_EXIT_CODE=1",
		].join("\n");
		const cases = [
			{ code: "server.ready_timeout", body: "", message: "state=unreachable" },
			{
				code: "server.ready_timeout",
				body: '{"ready":false,"state":"database_initializing"}',
				message: "state=database_initializing",
			},
			{
				code: "server.external_deps_timeout",
				body: '{"ready":false,"state":"database_unavailable","error":"auth_failed"}',
				message: "state=database_unavailable error=auth_failed",
			},
			{
				code: "server.start_failed",
				body: '{"ready":false,"state":"database_unavailable","error":"auth_failed"}',
				message: "state=database_unavailable error=auth_failed",
			},
			{ code: "server.start_failed", body: "", message: "state=unreachable" },
		];
		for (const item of cases) {
			rmSync(env.env.STUB_LOG, { force: true });
			const result = await runBash(
				dir,
				'export PATH="' + env.bin + ':$PATH"\n' +
					'export STUB_LOG="' + env.env.STUB_LOG + '"\n' +
					"export SERVER_HEALTH_LAST='" + item.body + "'\n" +
					base +
					"\nreport_failure " + item.code + ' "test"\n',
			);
			assert.match(result.stderr, /联系我们/, item.code);
			const ends = endBodies(env);
			assert.equal(ends.length, 1, item.code);
			assert.equal(ends[0].code, item.code);
			assert.equal(ends[0].message, item.message, item.code);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("成功 end 的赋值在输出段之前、成功分支内", async () => {
	const endCall = TEMPLATE.indexOf('SUCCESS_MESSAGE=$(report_end success)');
	const output = TEMPLATE.indexOf("# ---- 输出");
	const guard = TEMPLATE.indexOf('if [ "$INSTALL_DAEMON" -eq 0 ] || [ "$DAEMON_OK" -eq 1 ]; then');
	assert.ok(endCall >= 0, "找不到成功 end 调用");
	assert.ok(output > endCall, "成功 end 必须在输出段之前");
	assert.ok(endCall > guard, "成功 end 必须在成功分支内");
	assert.doesNotMatch(TEMPLATE, /\/api\/install\/fail/);
});


test("--only-server 就绪检查也绕代理", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		mkdirSync(env.configDir, { recursive: true });
		writeFileSync(
			join(env.configDir, "server.env"),
			[
				"BEECODEAI_SERVER_DATABASE_URL=postgresql://u:p@db:5432/beecodeai",
				"BEECODEAI_SERVER_MEILISEARCH_URL=http://meili:7700",
				"BEECODEAI_SERVER_MEILISEARCH_API_KEY=k",
			].join("\n") + "\n",
			"utf8",
		);
		const result = await runInstaller(env, ["--only-server"]);
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stdout, /外部 PostgreSQL \/ Meilisearch 连接正常/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("端口冲突残留：没挂网络的同名容器先删再起", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, ["--no-daemon"], { STUB_CONTAINER_NETWORKS: "0" });
		assert.equal(result.code, 0, result.stderr);
		const log = readLog(env);
		const services = [
			["postgres", "beecodeai-postgres-prod"],
			["meilisearch", "beecodeai-meilisearch-prod"],
			["server", "beecodeai-server-prod"],
		];
		for (const [service, name] of services) {
			const rm = log.indexOf("docker rm -f " + name);
			assert.ok(rm >= 0, name + " 没挂网络时必须先删除");
			const up = log.findIndex((line) => line.startsWith("docker compose ") && line.endsWith(" " + service));
			assert.ok(up > rm, service + " 必须在删除残留容器之后启动");
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("PUBLIC_URL 是本机地址时，接入器引导脚本下载也绕代理", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		seedEnv(env, ["DEPLOYMENT=prod", "PORT=9630", "PUBLIC_URL=http://localhost:9630", "PUBLIC_URL_AUTO=0"]);
		const result = await runInstaller(env, [], { STUB_INSTALL_SH_SERVER: "http://localhost:9630" });
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stdout, /已安装并运行/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("wait_ready：healthy / starting / running / 读不到但 HTTP 不可达时不能判定就绪", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const script = [
			extractFunction("server_http_ready"),
			extractFunction("wait_ready"),
			'docker_() { command docker "$@"; }',
			'curl_local() { curl --noproxy "*" "$@"; }',
			'fail() { printf "FAIL %s %s\\n" "$1" "$2"; exit 1; }',
			"wait_ready beecodeai-server-prod 4 server",
		].join("\n");
		for (const status of ["healthy", "starting", "running", ""]) {
			const result = await runBash(
				dir,
				'export PATH="' + env.bin + ':$PATH"\n' +
					'export STUB_LOG="' + env.env.STUB_LOG + '"\n' +
					"export STUB_CONTAINER_STATUS='" + status + "'\n" +
					"export STUB_HEALTH_FAIL=1\n" +
					script,
			);
			assert.notEqual(result.code, 0, "status=" + status);
			assert.match(result.stdout + result.stderr, /FAIL server\.ready_timeout/, "status=" + status);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("模式切换提示：两个方向都提示，同模式不提示", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		let result = await runInstaller(env, ["--no-daemon"]);
		assert.equal(result.code, 0, result.stderr);
		assert.doesNotMatch(result.stderr, /会切换到/);

		mkdirSync(env.configDir, { recursive: true });
		writeFileSync(
			join(env.configDir, "server.env"),
			"BEECODEAI_SERVER_DATABASE_URL=postgresql://u:p@h:5432/db\n" +
				"BEECODEAI_SERVER_MEILISEARCH_URL=http://h:7700\n" +
				"BEECODEAI_SERVER_MEILISEARCH_API_KEY=k\n",
		);
		result = await runInstaller(env, ["--only-server"]);
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stderr, /会切换到 --only-server/);
		assert.match(result.stderr, /请不带 --only-server 重跑/);

		result = await runInstaller(env, ["--only-server"]);
		assert.equal(result.code, 0, result.stderr);
		assert.doesNotMatch(result.stderr, /会切换到/);

		result = await runInstaller(env, ["--no-daemon"]);
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stderr, /会切换到默认装法/);
		assert.match(result.stderr, /请带上 --only-server 重跑/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("离线包缺当前架构镜像：明确失败，不静默转在线", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const otherArch = process.arch === "arm64" ? "amd64" : "arm64";
		const bundle = join(dir, "bundle");
		mkdirSync(join(bundle, "images", otherArch), { recursive: true });
		const script = join(bundle, "install-quick.sh");
		writeFileSync(script, readFileSync(env.script));
		chmodSync(script, 0o755);
		writeFileSync(join(bundle, "images", otherArch, "beecodeai-server.docker"), "x");
		const result = await new Promise((resolve) => {
			execFile(
				"bash",
				[script, "--no-daemon"],
				{ cwd: bundle, env: env.env, timeout: 60_000, encoding: "utf8" },
				(error, stdout, stderr) =>
					resolve({
						code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
						stdout,
						stderr,
					}),
			);
		});
		assert.notEqual(result.code, 0);
		assert.match(result.stderr, /离线包不含当前架构/);
		assert.doesNotMatch(readLog(env).join("\n"), /^docker pull/m);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("apt 临时源按架构选择 /ubuntu 或 /ubuntu-ports", async () => {
	const dir = makeDir();
	try {
		const makeBin = (arch) => {
			const bin = join(dir, "bin-" + arch);
			mkdirSync(bin, { recursive: true });
			writeStub(bin, "dpkg", '#!/usr/bin/env bash\nprintf "' + arch + '"\n');
			return bin;
		};
		const run = async (arch) => {
			const script = [
				extractFunction("apt_temp_source"),
				"system_repo=https://mirrors.ustc.edu.cn id=ubuntu codename=noble apt_temp_source",
			].join("\n");
			return runBash(dir, 'export PATH="' + makeBin(arch) + ':$PATH"\n' + script);
		};
		const amd64 = await run("amd64");
		assert.equal(amd64.code, 0, amd64.stderr);
		assert.match(amd64.stdout, /mirrors\.ustc\.edu\.cn\/ubuntu /);
		assert.doesNotMatch(amd64.stdout, /ubuntu-ports/);
		const arm64 = await run("arm64");
		assert.equal(arm64.code, 0, arm64.stderr);
		assert.match(arm64.stdout, /mirrors\.ustc\.edu\.cn\/ubuntu-ports/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("apt 超时只终止本次运行的 apt-get，不做全局匹配", () => {
	const text = Object.values(INCLUDES).join("\n");
	assert.doesNotMatch(text, /pkill -f "apt-get update"/);
	assert.ok(text.includes("APT_UA_MARKER"), "必须用本次运行独有的标记定位 apt-get");
	assert.ok(text.includes('pgrep -f "^(/usr/bin/)?apt-get'), "只匹配 apt-get 命令行");
});

test("非法端口失败后重跑：模式提示不影响重试", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const first = await runInstaller(env, ["--port", "99999", "--no-daemon"]);
		assert.equal(first.code, 1);
		assert.match(first.stderr, /端口超出范围/);
		assert.ok(existsSync(join(env.configDir, "deploy.env")), "失败后要留下配置（空文件）");
		assert.ok(
			!existsSync(join(env.home, "deploy", "beecodeai-prod", "compose.yaml")),
			"失败在 compose 之前，不应有 compose",
		);
		assert.doesNotMatch(first.stderr, /会切换到/);

		const second = await runInstaller(env, ["--port", "9631", "--no-daemon"]);
		assert.equal(second.code, 0, second.stderr);
		assert.doesNotMatch(second.stderr, /会切换到/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Docker 权限不足：提示加入 docker 组", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, [], { STUB_INFO_FAIL: "1" });
		assert.equal(result.code, 1);
		assert.match(result.stderr, /usermod -aG docker/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("macOS 的 Docker 提示不引导 Linux usermod", async () => {
	const dir = makeDir();
	try {
		const script = [
			extractFunction("no_docker_message"),
			'docker_bin_ok() { return 0; }',
			'fail() { printf "FAIL %s %s\\n" "$1" "$2"; exit 0; }',
			'OS=Darwin ENGINE=docker ENGINE_BIN=docker no_docker_message',
		].join("\n");
		const mac = await runBash(dir, script);
		assert.equal(mac.code, 0, mac.stderr);
		assert.match(mac.stdout, /Docker Desktop 或 OrbStack 没启动/);
		assert.doesNotMatch(mac.stdout, /usermod/);

		const linuxScript = [
			extractFunction("no_docker_message"),
			'docker_bin_ok() { return 0; }',
			'fail() { printf "FAIL %s %s\\n" "$1" "$2"; exit 0; }',
			'OS=Linux ENGINE=docker ENGINE_BIN=docker no_docker_message',
		].join("\n");
		const linux = await runBash(dir, linuxScript);
		assert.match(linux.stdout, /usermod -aG docker/);
		assert.doesNotMatch(linux.stdout, /Docker Desktop/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

	test("label_daemon_bin_dir：SELinux enforcing 时把接入器 bin 目录标成 bin_t", async () => {
		const dir = makeDir();
		try {
			const home = join(dir, "home");
			const bin = join(dir, "bin");
			mkdirSync(home, { recursive: true });
			mkdirSync(bin, { recursive: true });
			const chconLog = join(dir, "chcon.log");
			writeFileSync(join(bin, "chcon"), "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$CHCON_LOG\"\n", { mode: 0o755 });
			writeFileSync(join(dir, "enforce"), "1\n");
			writeFileSync(join(dir, "permissive"), "0\n");
			const script = [
				extractFunction("label_daemon_bin_dir"),
				'export HOME="' + home + '"',
				'export CHCON_LOG="' + chconLog + '"',
				'export PATH="' + bin + ':$PATH"',
				'DEPLOYMENT=demo label_daemon_bin_dir "' + join(dir, "enforce") + '"',
				"echo enforcing_done",
				'DEPLOYMENT=demo label_daemon_bin_dir "' + join(dir, "permissive") + '"',
				'DEPLOYMENT=demo label_daemon_bin_dir "' + join(dir, "absent") + '"',
				"echo all_done",
			].join("\n");
			const result = await runBash(dir, script);
			assert.equal(result.code, 0, result.stderr);
			assert.match(result.stdout, /enforcing_done/);
			assert.equal(readFileSync(chconLog, "utf8").trim(), "-R -t bin_t " + join(home, ".beecodeai-demo", "bin"));
			assert.ok(existsSync(join(home, ".beecodeai-demo", "bin")));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

test("kill_apt_fetch：只终止本次标记的 apt-get，无关进程保留", async () => {
	const dir = makeDir();
	try {
		const script = [
			extractFunction("kill_apt_fetch"),
			"touch /tmp/beecodeai-installer-probe",
			"bash -c 'exec -a apt-get tail -f /dev/null /tmp/beecodeai-installer-probe' & marked=$!",
			"bash -c 'exec -a apt-get tail -f /dev/null' & other=$!",
			"sleep 0.3",
			"APT_UA_MARKER=beecodeai-installer-probe SUDO= kill_apt_fetch",
			"sleep 0.2",
			'kill -0 "$marked" 2>/dev/null && echo MARKED_ALIVE || echo MARKED_GONE',
			'kill -0 "$other" 2>/dev/null && echo OTHER_ALIVE || echo OTHER_DEAD',
			'kill "$other" 2>/dev/null || true',
			"rm -f /tmp/beecodeai-installer-probe",
		].join("\n");
		const result = await runBash(dir, script);
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stdout, /MARKED_GONE/);
		assert.match(result.stdout, /OTHER_ALIVE/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("新装自动选端口：9630 被监听时用 9631", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, ["--no-daemon"], {
			STUB_LISTENING_PORTS: "9630",
			STUB_METADATA_IP: "203.0.113.10",
		});
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stderr, /端口 9630 已被占用，改用 9631/);
		const values = readEnvFile(env);
		assert.equal(values.PORT, "9631");
		assert.equal(values.PUBLIC_URL, "http://203.0.113.10:9631");
		const compose = readFileSync(join(deploymentDir(env, "prod"), "compose.yaml"), "utf8");
		assert.match(compose, /- "9631:9630"/);
		assert.match(result.stdout, /安全组放行入方向 TCP 9631/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("新装自动选端口：9630、9631 都被监听时用 9632", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, ["--no-daemon"], {
			STUB_LISTENING_PORTS: "9630 9631",
		});
		assert.equal(result.code, 0, result.stderr);
		assert.equal(readEnvFile(env).PORT, "9632");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("新装自动选端口：100 个都监听时明确失败，且只读一次监听表", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const ports = Array.from({ length: 100 }, (_, index) => String(9630 + index)).join(" ");
		const result = await runInstaller(env, ["--no-daemon"], { STUB_LISTENING_PORTS: ports });
		assert.equal(result.code, 1);
		assert.match(result.stderr, /9630 起没有空闲端口；请用 --port 指定一个空闲端口/);
		assert.equal(
			readLog(env).filter((line) => line.startsWith("ss ")).length,
			1,
			"自动选择只能读一次监听表，不能按候选端口逐个起 ss",
		);
		assert.equal(existsSync(join(deploymentDir(env, "prod"), "compose.yaml")), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("显式 --port 被监听：启动前失败，不生成 compose", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, ["--port", "9630", "--no-daemon"], {
			STUB_LISTENING_PORTS: "9630",
		});
		assert.equal(result.code, 1);
		assert.match(result.stderr, /端口 9630 已被占用；换一个 --port/);
		assert.ok(
			!readLog(env).some((line) => line.startsWith("docker compose") && / up( |$)/.test(line)),
			"不能启动 compose",
		);
		assert.equal(existsSync(join(env.home, "deploy", "beecodeai-prod", "compose.yaml")), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("重跑沿用配置端口：自己的 Server 占着也不误报，换端口才校验", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		seedEnv(env, ["DEPLOYMENT=prod", "PORT=9635", "PUBLIC_URL=http://localhost:9635", "PUBLIC_URL_AUTO=0", "PUBLIC_URL_SOURCE=explicit"]);
		const rerun = await runInstaller(env, ["--no-daemon"], {
			STUB_LISTENING_PORTS: "9635",
			STUB_METADATA_IP: "203.0.113.10",
		});
		assert.equal(rerun.code, 0, rerun.stderr);
		assert.equal(readEnvFile(env).PORT, "9635");
		assert.equal(readLog(env).filter((line) => line.startsWith("ss ")).length, 0, "重跑同端口不需要读监听表");

		const same = await runInstaller(env, ["--port", "9635", "--no-daemon"], {
			STUB_LISTENING_PORTS: "9635",
		});
		assert.equal(same.code, 0, same.stderr);

		const moved = await runInstaller(env, ["--port", "9636", "--no-daemon"], {
			STUB_LISTENING_PORTS: "9635 9636",
		});
		assert.equal(moved.code, 1);
		assert.match(moved.stderr, /端口 9636 已被占用；换一个 --port/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("显式 --public-url 不自动选端口：9630 被监听就失败", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, ["--public-url", "http://example.test", "--no-daemon"], {
			STUB_LISTENING_PORTS: "9630",
		});
		assert.equal(result.code, 1);
		assert.match(result.stderr, /端口 9630 已被占用；换一个 --port 或先释放 9630/);
		assert.equal(existsSync(join(env.home, "deploy", "beecodeai-prod", "compose.yaml")), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("显式 --public-url、9630 空闲：用 9630 并保留显式地址", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, ["--public-url", "http://example.test", "--no-daemon"]);
		assert.equal(result.code, 0, result.stderr);
		const values = readEnvFile(env);
		assert.equal(values.PORT, "9630");
		assert.equal(values.PUBLIC_URL, "http://example.test");
		assert.equal(values.PUBLIC_URL_SOURCE, "explicit");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("监听表读不到：静默跳过检测，按默认端口安装", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, ["--no-daemon"], { STUB_LISTENING_UNAVAILABLE: "1" });
		assert.equal(result.code, 0, result.stderr);
		assert.equal(readEnvFile(env).PORT, "9630");
		assert.doesNotMatch(result.stderr, /无法检测端口占用/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("监听表读不到、显式 --port：静默跳过检测，用显式端口", async () => {
	const dir = makeDir();
	try {
		const env = makeEnv(dir);
		const result = await runInstaller(env, ["--port", "9631", "--no-daemon"], {
			STUB_LISTENING_UNAVAILABLE: "1",
		});
		assert.equal(result.code, 0, result.stderr);
		assert.equal(readEnvFile(env).PORT, "9631");
		assert.doesNotMatch(result.stderr, /无法检测端口占用/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("端口解析：冒号与 macOS netstat 的点分地址都能取到端口", async () => {
	const dir = makeDir();
	try {
		const script = [
			extractFunction("port_of_address"),
			'printf "%s\\n" "$(port_of_address "0.0.0.0:9630")"',
			'printf "%s\\n" "$(port_of_address "[::]:9631")"',
			'printf "%s\\n" "$(port_of_address "127.0.0.1.9632")"',
			'printf "%s\\n" "$(port_of_address "::1.9633")"',
		].join("\n");
		const result = await runBash(dir, script);
		assert.equal(result.code, 0, result.stderr);
		assert.deepEqual(result.stdout.trim().split("\n"), ["9630", "9631", "9632", "9633"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("macOS netstat 监听表：只取 LISTEN 的本地端口，忽略已建立连接", async () => {
	const dir = makeDir();
	try {
		const bin = join(dir, "bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(
			join(bin, "netstat"),
			"#!/usr/bin/env bash\ncat <<'OUT'\nActive Internet connections (including servers)\nProto Recv-Q Send-Q Local Address Foreign Address (state)\ntcp4 0 0 127.0.0.1.9630 *.* LISTEN\ntcp4 0 0 127.0.0.1.9631 127.0.0.1.5000 ESTABLISHED\ntcp6 0 0 ::1.9632 *.* LISTEN\nOUT\n",
			{ mode: 0o755 },
		);
		const script = [
			extractFunction("port_of_address"),
			extractFunction("load_listening_ports"),
			"OS=Darwin",
			'export PATH="' + bin + ':$PATH"',
			"load_listening_ports",
			'printf "%s\\n" "$LISTENING_PORTS"',
		].join("\n");
		const result = await runBash(dir, script);
		assert.equal(result.code, 0, result.stderr);
		assert.equal(result.stdout.trim(), "9630  9632");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
