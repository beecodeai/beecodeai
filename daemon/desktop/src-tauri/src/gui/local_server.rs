//! 本机服务端：环境检测、一键安装、读取访问地址与登录码。
//!
//! Windows 没有原生 Docker 路径：安装脚本在 WSL2 的默认发行版里跑；macOS 直接跑。
//! 检测口径与安装脚本保持一致（Docker + Compose；当前用户没权限但 sudo 可用也算可用）。

use std::collections::BTreeMap;
#[cfg(windows)]
use std::io::Write;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::Emitter;

#[cfg(windows)]
use crate::platform::hidden_command;

/// prod 桌面从正式站点下载最新安装脚本（与用户手敲的安装命令同一条）。
///
/// 指向的是本仓库 `deploy/installer/install-quick.sh` 的发布形态：发版后线上这份就是它的渲染结果，
/// 仓库是唯一真源；线上落后只说明新版本还没发版，不代表有两份脚本。
///
/// 非 prod 桌面不访问这个地址：构建期把本次 `build/install-quick.sh` 复制成包内 sidecar
/// `install-server.sh`，安装脚本里的 buildId、镜像 tag、上报 origin 都与桌面构建一致。
const INSTALL_URL: &str = "https://code.ezboti.com/install.sh";
/// 非 prod 桌面包随包携带的安装脚本文件名（Windows/Linux 在可执行文件同目录，macOS 在 Contents/Resources）。
const INSTALL_SCRIPT_FILE: &str = "install-server.sh";
/// 服务端发布端口（容器内部仍是 9630）。
///
/// Windows 上共享要在 9630 监听，两者必须错开：否则 iphlpsvc 的 0.0.0.0:9630
/// 会挡住 wslrelay 的 127.0.0.1:9630，服务端一重启就丢掉 Windows 侧入口。
/// macOS 没有这个冲突，保持 9630 不动。
#[cfg(windows)]
const PORT: u16 = 19630;
#[cfg(not(windows))]
const PORT: u16 = 9630;
const LOG_EVENT: &str = "local-server-log";

static INSTALLING: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerStatus {
    pub found: bool,
    pub running: bool,
    pub compose: bool,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WslStatus {
    pub available: bool,
    pub distro: String,
    /// 默认发行版当前是 Stopped：这次探测没有进 WSL，安装/运行状态都读不到。
    pub stopped: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalServerStatus {
    pub ready: bool,
    pub guidance: String,
    pub wsl: Option<WslStatus>,
    pub docker: DockerStatus,
    pub installed: bool,
    pub running: bool,
    pub initialized: Option<bool>,
    pub server_build_id: Option<String>,
    /// 本机服务端 health 里的搜索状态；旧服务端没有时为 None。
    pub search_state: Option<String>,
    pub public_url: Option<String>,
    /// 只有本机能访问（Windows 的 WSL NAT 没暴露到局域网）。
    pub local_only: bool,
    pub bootstrap_code: Option<String>,
    pub deployment: String,
    pub error: Option<String>,
}

impl LocalServerStatus {
    fn empty() -> Self {
        Self {
            ready: false,
            guidance: String::new(),
            wsl: None,
            docker: DockerStatus {
                found: false,
                running: false,
                compose: false,
                detail: String::new(),
            },
            installed: false,
            running: false,
            initialized: None,
            server_build_id: None,
            search_state: None,
            public_url: None,
            local_only: false,
            bootstrap_code: None,
            deployment: deployment(),
            error: None,
        }
    }
}

/// 本构建的部署代号。prod 构建仍是 prod；非 prod 构建装到自己的部署目录。
fn deployment() -> String {
    crate::desktop::paths::deployment_or_prod()
}

fn deploy_dir_for(deployment: &str) -> String {
    format!("~/deploy/beecodeai-{deployment}")
}

/// 安装器唯一的配置位置：`deploy/installer/install-quick.sh` 只写这里。
fn deploy_env_path_for(deployment: &str) -> String {
    format!("{}/config/deploy.env", deploy_dir_for(deployment))
}

fn deploy_env_path() -> String {
    deploy_env_path_for(&deployment())
}

/// 能否一键安装。
///
/// Docker 已经在跑：只要 Compose v2 在就行。
/// 没有 Docker：站点脚本会在 Ubuntu 上自动装，前提是 WSL 里 sudo 免密；
///   Docker 命令在但跑不起来（没启动 / 没权限）不算可用，安装必然失败。
fn install_ready(has_docker: bool, running: bool, compose: bool, sudo_nopass: bool) -> bool {
    if running && compose {
        return true;
    }
    !has_docker && sudo_nopass
}

/// 运行一条命令并取 UTF-8 输出（Windows 下不弹控制台窗口）。
#[cfg(windows)]
fn run_output(command: &mut Command) -> Result<String, String> {
    let label = command_label(command);
    let output = command
        .output()
        .map_err(|error| format!("无法执行 {label}：{error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        return Err(if stderr.is_empty() {
            format!("{label} 退出码 {}", output.status)
        } else {
            stderr
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

#[cfg(windows)]
fn command_label(command: &Command) -> String {
    let program = command.get_program().to_string_lossy().into_owned();
    let args: Vec<String> = command
        .get_args()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    if args.is_empty() {
        program
    } else {
        format!("{program} {}", args.join(" "))
    }
}

#[cfg(windows)]
fn wsl(command: &str) -> Result<String, String> {
    let mut cmd = hidden_command(std::ffi::OsStr::new("wsl.exe"));
    cmd.args(["-e", "sh", "-lc", command]);
    run_output(&mut cmd)
}

/// 默认发行版的（名称，STATE）。`wsl -l -v` 只读，不会把发行版拉起来。
///
/// 输出是 UTF-16LE，复用 `lan_sharing` 的解码与解析，不在这里再写一份。
#[cfg(windows)]
fn wsl_default() -> Option<(String, String)> {
    let output = hidden_command(std::ffi::OsStr::new("wsl.exe"))
        .args(["-l", "-v"])
        .output()
        .ok()?;
    let text = crate::lan_sharing::decode_wsl_list(&output.stdout);
    crate::lan_sharing::parse_wsl_default_line(&text)
}

#[cfg(windows)]
fn wsl_stopped() -> bool {
    wsl_default().is_some_and(|(_, state)| state.eq_ignore_ascii_case("Stopped"))
}

/// WSL 停着时的一屏：读不到安装状态，所以只说清楚发生了什么、下一步点哪。
// 只在 Windows 分支调用；单测要在 Linux 上跑，函数本身不按平台裁掉。
#[cfg_attr(not(windows), allow(dead_code))]
fn wsl_stopped_status(distro: String) -> LocalServerStatus {
    let mut status = LocalServerStatus::empty();
    status.wsl = Some(WslStatus {
        available: true,
        distro,
        stopped: true,
    });
    status.docker = DockerStatus {
        found: false,
        running: false,
        compose: false,
        detail: "WSL 已停止".to_owned(),
    };
    status.guidance = "WSL 已停止。启动服务器后会自动恢复。".to_owned();
    status
}

#[cfg(windows)]
fn detect() -> LocalServerStatus {
    // 打开本机页就会走到这里。`wsl -e` 会把被系统回收的发行版重新拉起来，
    // 探测不该有这种副作用：先看只读的 `wsl -l -v`，明确停着就不进 WSL。
    if let Some((distro, state)) = wsl_default() {
        if state.eq_ignore_ascii_case("Stopped") {
            return wsl_stopped_status(distro);
        }
    }
    let mut status = LocalServerStatus::empty();
    let probe = r#"
printf 'distro=%s\n' "$WSL_DISTRO_NAME"
if command -v sudo >/dev/null 2>&1; then
  if sudo -n true >/dev/null 2>&1; then echo 'sudo=nopass'; else echo 'sudo=password'; fi
else
  echo 'sudo=missing'
fi
if command -v docker >/dev/null 2>&1; then
  echo 'docker=found'
  if docker info >/dev/null 2>&1; then
    echo 'access=user'
  elif sudo -n docker info >/dev/null 2>&1; then
    echo 'access=sudo'
  else
    echo 'access=denied'
  fi
  if docker compose version >/dev/null 2>&1; then echo 'compose=ok'; else echo 'compose=missing'; fi
else
  echo 'docker=missing'
  echo 'access=denied'
  echo 'compose=missing'
fi
"#;
    let output = match wsl(probe) {
        Ok(value) => value,
        Err(error) => {
            status.wsl = Some(WslStatus {
                available: false,
                distro: String::new(),
                stopped: false,
            });
            status.error = Some(error);
            status.guidance = "没有检测到可用的 WSL2。先安装 WSL2：以管理员身份运行 wsl --install，重启后再回来检测。".to_owned();
            return status;
        }
    };
    let vars = parse_env(&output);
    let distro = vars.get("distro").cloned().unwrap_or_default();
    let sudo = vars.get("sudo").cloned().unwrap_or_default();
    let has_docker = vars.get("docker").map(String::as_str) == Some("found");
    let access = vars.get("access").cloned().unwrap_or_default();
    let compose = vars.get("compose").map(String::as_str) == Some("ok");
    status.wsl = Some(WslStatus {
        available: !distro.is_empty(),
        distro: if distro.is_empty() {
            "WSL".to_owned()
        } else {
            distro
        },
        stopped: false,
    });
    let running = has_docker && (access == "user" || access == "sudo");
    status.docker = DockerStatus {
        found: has_docker,
        running,
        compose,
        detail: if !has_docker && sudo == "nopass" {
            "WSL 里没有 Docker，安装时会自动补装".to_owned()
        } else if !has_docker {
            "WSL 里没有 Docker".to_owned()
        } else if running {
            String::new()
        } else {
            "Docker 在运行，但当前用户没有权限".to_owned()
        },
    };
    status.ready = install_ready(has_docker, running, compose, sudo == "nopass");
    status.guidance = wsl_guidance(&status);
    status
}

#[cfg(windows)]
fn wsl_guidance(status: &LocalServerStatus) -> String {
    if status.ready {
        return String::new();
    }
    if status.docker.found {
        return "Docker 没有在运行，或当前用户没有权限。先在 WSL 里启动 Docker 并让当前用户能直接运行 docker，再点「重新检测」。"
            .to_owned();
    }
    "WSL 里还没有 Docker。安装器会在安装时补装；如果提示权限不足，先在 WSL 里装好 Docker 再回来检测。".to_owned()
}

#[cfg(not(windows))]
fn docker_binary() -> Option<String> {
    let home = std::env::var("HOME").unwrap_or_default();
    let candidates = [
        "docker".to_owned(),
        "/usr/local/bin/docker".to_owned(),
        "/opt/homebrew/bin/docker".to_owned(),
        format!("{home}/.orbstack/bin/docker"),
        "/Applications/Docker.app/Contents/Resources/bin/docker".to_owned(),
    ];
    for candidate in candidates {
        let mut cmd = Command::new(&candidate);
        cmd.arg("--version");
        if let Ok(output) = cmd.output() {
            if output.status.success() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(not(windows))]
fn detect() -> LocalServerStatus {
    let mut status = LocalServerStatus::empty();
    let Some(docker) = docker_binary() else {
        status.docker = DockerStatus {
            found: false,
            running: false,
            compose: false,
            detail: "没有检测到 Docker".to_owned(),
        };
        status.guidance = "先安装并启动 Docker，再点「重新检测」。".to_owned();
        return status;
    };
    let mut info = Command::new(&docker);
    info.args(["info", "--format", "{{.ServerVersion}}"]);
    let running = info
        .output()
        .map(|out| out.status.success())
        .unwrap_or(false);
    let mut compose_cmd = Command::new(&docker);
    compose_cmd.args(["compose", "version"]);
    let compose = compose_cmd
        .output()
        .map(|out| out.status.success())
        .unwrap_or(false);
    status.docker = DockerStatus {
        found: true,
        running,
        compose,
        detail: if running {
            String::new()
        } else {
            "Docker 已安装，但没有运行".to_owned()
        },
    };
    status.ready = install_ready(true, running, compose, false);
    status.guidance = if !running {
        "Docker 没在运行。先启动 Docker，再点「重新检测」。".to_owned()
    } else if !compose {
        "Docker 缺 Compose v2，请先装好 Docker Compose v2。".to_owned()
    } else {
        String::new()
    };
    status
}

/// 是否已经装过本机服务端（决定共享开关是否显示）。
///
/// WSL 停着时不读：读它要进 WSL（`wsl -e`），会把被回收的发行版拉起来。
/// 读不到就当没装——服务端一启动就会恢复判定，共享卡片随即回来。
pub(crate) fn env_present() -> bool {
    #[cfg(windows)]
    if wsl_stopped() {
        return false;
    }
    read_env_text().is_some()
}

fn read_env_text() -> Option<String> {
    #[cfg(windows)]
    {
        let path = deploy_env_path();
        if let Ok(text) = wsl(&format!("cat {path} 2>/dev/null")) {
            if !text.trim().is_empty() {
                return Some(text);
            }
        }
        None
    }
    #[cfg(not(windows))]
    {
        let home = std::env::var("HOME").ok()?;
        read_env_text_at(&home)
    }
}

/// 非 Windows 的读配置文件路径；把 home 抽成参数，单测才能指到临时目录。
///
/// 这个分支在 Windows 上不会执行（那边走 `wsl cat`），所以只在非 Windows 编译。
#[cfg(not(windows))]
fn read_env_text_at_for(home: &str, deployment: &str) -> Option<String> {
    let path = deploy_env_path_for(deployment).replacen('~', home, 1);
    std::fs::read_to_string(path).ok()
}

#[cfg(not(windows))]
fn read_env_text_at(home: &str) -> Option<String> {
    read_env_text_at_for(home, &deployment())
}

/// 从 deploy.env 文本读服务端发布端口；缺 `PORT` 或值非法时回落 `default`。
fn deploy_port_from(text: &str, default: u16) -> u16 {
    parse_env(text)
        .get("PORT")
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(default)
}

/// 部署实际使用的服务端发布端口（`install-quick.sh` 写在 `config/deploy.env`）。
pub(crate) fn deploy_port() -> u16 {
    read_env_text()
        .map(|text| deploy_port_from(&text, PORT))
        .unwrap_or(PORT)
}

/// 解析 deploy.env；注释与空行跳过，值去掉首尾空白。
fn parse_env(text: &str) -> BTreeMap<String, String> {
    let mut vars = BTreeMap::new();
    for line in text.lines() {
        let line = line.trim_end_matches('\r').trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        vars.insert(key.trim().to_owned(), value.trim().to_owned());
    }
    vars
}

fn first_value(vars: &BTreeMap<String, String>, keys: &[&str]) -> Option<String> {
    keys.iter()
        .filter_map(|key| vars.get(*key))
        .find(|value| !value.is_empty())
        .cloned()
}

struct Health {
    ready: bool,
    initialized: Option<bool>,
    build_id: Option<String>,
    deployment: Option<String>,
    search_state: Option<String>,
}

fn health(url: &str) -> Option<Health> {
    let endpoint = format!("{}/api/server/health", url.trim_end_matches('/'));
    let request = ureq::post(&endpoint)
        .timeout(Duration::from_secs(3))
        .set("content-type", "application/json");
    let response = request.send_string("{}").ok()?;
    let body = response.into_string().ok()?;
    let value = serde_json::from_str::<serde_json::Value>(&body).ok()?;
    let text = |value: &serde_json::Value, key: &str| {
        value
            .get(key)
            .and_then(|item| item.as_str())
            .map(str::to_owned)
    };
    Some(Health {
        ready: value.get("ready").and_then(|item| item.as_bool()) == Some(true),
        initialized: value.get("initialized").and_then(|item| item.as_bool()),
        build_id: text(&value, "buildId"),
        deployment: text(&value, "deployment"),
        search_state: value
            .get("search")
            .and_then(|search| search.get("state"))
            .and_then(|state| state.as_str())
            .map(str::to_owned),
    })
}

fn is_loopback_url(url: &str) -> bool {
    let rest = url.split("://").nth(1).unwrap_or(url);
    let host = rest.split('/').next().unwrap_or(rest);
    let host = host.rsplit('@').next().unwrap_or(host);
    let host = if host.starts_with('[') {
        host.split(']')
            .next()
            .unwrap_or(host)
            .trim_start_matches('[')
            .to_owned()
    } else {
        host.split(':').next().unwrap_or(host).to_owned()
    };
    matches!(host.as_str(), "localhost" | "127.0.0.1" | "::1")
}

fn read_status(mut status: LocalServerStatus) -> LocalServerStatus {
    // WSL 停着时读不到配置：读它要进 WSL，会把发行版拉起来。
    if status.wsl.as_ref().is_some_and(|wsl| wsl.stopped) {
        return status;
    }
    let Some(text) = read_env_text() else {
        return status;
    };
    let vars = parse_env(&text);
    let url = first_value(&vars, &["PUBLIC_URL", "BEECODEAI_SERVER_PUBLIC_URL"]);
    let code = first_value(
        &vars,
        &["BOOTSTRAP_CODE", "BEECODEAI_SERVER_BOOTSTRAP_CODE"],
    );
    let deployment = first_value(&vars, &["DEPLOYMENT", "BEECODEAI_SERVER_DEPLOYMENT"]);
    // 端口也用这份已解析的配置，不再为报错文案多读一次配置。
    let port = first_value(&vars, &["PORT"])
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(PORT);
    status.installed = true;
    if let Some(deployment) = deployment {
        status.deployment = deployment;
    }
    status.local_only = url.as_deref().is_none_or(is_loopback_url);
    status.public_url = url.clone();
    if let Some(url) = url {
        if let Some(health) = health(&url) {
            // 端口可能被另一套本机服务端占着：部署代号不一致就不算我们的服务在跑。
            let same_deployment = health
                .deployment
                .as_deref()
                .is_none_or(|deployment| deployment == status.deployment);
            status.running = health.ready && same_deployment;
            status.initialized = health.initialized;
            status.server_build_id = health.build_id;
            status.search_state = health.search_state;
            if !same_deployment {
                status.error = Some(format!(
                    "{port} 端口上运行的是另一个本机服务端，不是这个部署"
                ));
            }
        }
    }
    status.bootstrap_code = code;
    status
}

#[tauri::command(async)]
pub fn local_server_status() -> Result<LocalServerStatus, String> {
    Ok(read_status(detect()))
}

/// 安装中给前端的日志行。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LogLine {
    line: String,
}

fn emit_line(app: &tauri::AppHandle, line: &str) {
    let _ = app.emit(
        LOG_EVENT,
        LogLine {
            line: line.to_owned(),
        },
    );
}

/// 安装脚本首行：站点现在的脚本是 `#!/usr/bin/env bash`，旧版是 `#!/bin/sh`。
/// 两种都放行，并且正文必须带 BeeCodeAI 标记——避免把错误页或跳转页当脚本执行。
fn is_install_script(script: &str) -> bool {
    let first_line = script.lines().next().unwrap_or("").trim_end();
    matches!(first_line, "#!/bin/sh" | "#!/usr/bin/env bash") && script.contains("BeeCodeAI")
}

fn download_install_script() -> Result<String, String> {
    let response = ureq::get(INSTALL_URL)
        .timeout(Duration::from_secs(60))
        .call()
        .map_err(|error| format!("下载安装脚本失败：{error}"))?;
    let script = response
        .into_string()
        .map_err(|error| format!("读取安装脚本失败：{error}"))?;
    if !is_install_script(&script) {
        return Err("下载到的安装脚本内容不对，请稍后重试".to_owned());
    }
    Ok(script)
}

/// 非 prod 桌面包内的安装脚本路径。
///
/// Windows/Linux 在可执行文件同目录；macOS 在 App bundle 的 `Contents/Resources`。
/// 文件名固定 `install-server.sh`，与构建脚本复制时使用的名字一致。
fn sidecar_path_for(exe: &Path, macos_bundle: bool) -> Option<PathBuf> {
    let dir = exe.parent()?;
    if macos_bundle {
        return Some(dir.parent()?.join("Resources").join(INSTALL_SCRIPT_FILE));
    }
    Some(dir.join(INSTALL_SCRIPT_FILE))
}

fn packaged_install_script() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    let path = sidecar_path_for(&exe, cfg!(target_os = "macos"))?;
    std::fs::read_to_string(path).ok()
}

/// 选择安装脚本：prod 用站点最新脚本；非 prod 用随包 sidecar。
///
/// 抽成纯函数是为了覆盖「非 prod 缺脚本时不联网、不回退正式站点」的分支。
fn resolve_install_script(
    deployment: &str,
    packaged: Option<String>,
    download_site: impl FnOnce() -> Result<String, String>,
) -> Result<String, String> {
    if deployment == "prod" {
        return download_site();
    }
    let script = packaged.ok_or_else(|| {
        format!("当前桌面构建没有携带安装脚本（缺少 {INSTALL_SCRIPT_FILE}），无法安装服务器")
    })?;
    if !is_install_script(&script) {
        return Err(format!(
            "安装脚本内容不对（{INSTALL_SCRIPT_FILE}），请重新安装桌面端"
        ));
    }
    Ok(script)
}

fn install_script() -> Result<String, String> {
    resolve_install_script(
        &deployment(),
        packaged_install_script(),
        download_install_script,
    )
}

/// Windows 宿主当前走默认路由的局域网地址（UDP connect 只查路由，不发包）。
///
/// 44588 复盘时按「无调用点」删过它——那个前提在共享开关（本分支）合入后不成立：
/// `sharing.rs` 用它算「其他设备用」的局域网地址，所以这里恢复并保持 `pub(crate)`。
#[cfg(windows)]
pub(crate) fn windows_lan_ip() -> Option<String> {
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("8.8.8.8:80").ok()?;
    socket
        .local_addr()
        .ok()
        .map(|address| address.ip().to_string())
}
/// 安装器参数。`existing` = 部署根下已经有 `config/deploy.env`：
/// 这时端口与访问地址**以配置为准**（不带 `--port`/`--public-url`，安装器沿用配置里的值），
/// 避免 App 把用户改过的端口或对外地址覆盖回去；只有首次安装才给平台默认值。
fn install_args_for(deployment: &str, existing: bool) -> Vec<String> {
    #[allow(unused_mut)]
    let mut args = vec![
        "--no-daemon".to_owned(),
        "--deployment".to_owned(),
        deployment.to_owned(),
    ];
    if !existing {
        args.push("--port".to_owned());
        args.push(PORT.to_string());
        #[cfg(windows)]
        {
            let url = format!("http://localhost:{PORT}");
            // 安装脚本只解析空格分隔的参数；传 `--public-url=...` 会被当成未知参数。
            args.push("--public-url".to_owned());
            args.push(url);
        }
    }
    args
}

fn install_args(existing: bool) -> Vec<String> {
    install_args_for(&deployment(), existing)
}

fn spawn_installer(
    script: &str,
    args: &[String],
) -> Result<(std::process::Child, Option<std::path::PathBuf>), String> {
    #[cfg(windows)]
    {
        // stdin 喂脚本、落盘后再执行：安装脚本会检查 $0 是文件，不能直接 bash -s。
        let command = format!(
            "cat > /tmp/beecodeai-local-server-install.sh && bash /tmp/beecodeai-local-server-install.sh {}",
            args.join(" ")
        );
        let mut cmd = hidden_command(std::ffi::OsStr::new("wsl.exe"));
        cmd.args(["-e", "bash", "-lc", &command])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd
            .spawn()
            .map_err(|error| format!("启动 WSL 失败：{error}"))?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(script.as_bytes())
                .map_err(|error| format!("写入安装脚本失败：{error}"))?;
        }
        Ok((child, None))
    }
    #[cfg(not(windows))]
    {
        let dir = std::env::temp_dir();
        let path = dir.join(format!("beecodeai-local-server-{}.sh", std::process::id()));
        std::fs::write(&path, script).map_err(|error| format!("写入安装脚本失败：{error}"))?;
        let mut cmd = Command::new("/bin/bash");
        cmd.arg(&path)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let child = cmd
            .spawn()
            .map_err(|error| format!("启动安装脚本失败：{error}"))?;
        Ok((child, Some(path)))
    }
}

fn tail_text(lines: &[String]) -> String {
    lines
        .iter()
        .rev()
        .take(8)
        .rev()
        .cloned()
        .collect::<Vec<_>>()
        .join("\n")
}

fn run_install(app: &tauri::AppHandle) -> Result<LocalServerStatus, String> {
    let script = install_script()?;
    // 已有部署时端口/地址以配置为准：不带 --port/--public-url，安装器沿用 config/deploy.env 里的值。
    let existing = read_env_text().is_some();
    emit_line(app, "开始安装本机服务端…");
    let (mut child, script_path) = spawn_installer(&script, &install_args(existing))?;
    let tail = Arc::new(Mutex::new(Vec::<String>::new()));

    let stderr = child.stderr.take();
    let stderr_app = app.clone();
    let stderr_tail = Arc::clone(&tail);
    let stderr_thread = std::thread::spawn(move || {
        let Some(stderr) = stderr else { return };
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            push_tail(&stderr_tail, &line);
            emit_line(&stderr_app, &line);
        }
    });

    if let Some(stdout) = child.stdout.take() {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            push_tail(&tail, &line);
            emit_line(app, &line);
        }
    }
    let _ = stderr_thread.join();
    let exit = child
        .wait()
        .map_err(|error| format!("等待安装结束失败：{error}"))?;
    if let Some(path) = script_path {
        let _ = std::fs::remove_file(path);
    }

    if !exit.success() {
        let lines = tail.lock().map(|lines| lines.clone()).unwrap_or_default();
        let detail = tail_text(&lines);
        return Err(if detail.is_empty() {
            format!("安装脚本退出码 {exit}")
        } else {
            detail
        });
    }
    Ok(read_status(detect()))
}

fn push_tail(tail: &Arc<Mutex<Vec<String>>>, line: &str) {
    if let Ok(mut lines) = tail.lock() {
        lines.push(line.to_owned());
        if lines.len() > 40 {
            lines.remove(0);
        }
    }
}

#[tauri::command]
pub async fn local_server_install(app: tauri::AppHandle) -> Result<LocalServerStatus, String> {
    if INSTALLING.swap(true, Ordering::SeqCst) {
        return Err("正在安装，请稍候".to_owned());
    }
    let joined = tauri::async_runtime::spawn_blocking(move || run_install(&app))
        .await
        .map_err(|error| format!("安装任务失败：{error}"));
    INSTALLING.store(false, Ordering::SeqCst);
    joined?
}

/// 停/启用的 compose 脚本：与安装脚本同一条调用；环境文件、部署代号与 read_status 一致。
fn compose_script_for(deployment: &str, action: &str) -> String {
    format!(
        r#"DIR="$HOME/deploy/beecodeai-{deployment}"
COMPOSE="$DIR/compose.yaml"
ENV="$DIR/config/deploy.env"
if [ ! -f "$COMPOSE" ] || [ ! -f "$ENV" ]; then
  echo "本机还没有安装服务端" >&2
  exit 3
fi
# WSL 冷启动 / Docker 没启动：免密 sudo 可用时先拉起 dockerd，再等它就绪。
if ! docker info >/dev/null 2>&1 && ! sudo -n docker info >/dev/null 2>&1; then
  if sudo -n true >/dev/null 2>&1; then
    sudo -n service docker start >/dev/null 2>&1 || sudo -n systemctl start docker >/dev/null 2>&1 || true
  fi
fi
DOCKER=""
i=0
while [ $i -lt 30 ]; do
  if docker info >/dev/null 2>&1; then DOCKER=docker; break; fi
  if sudo -n docker info >/dev/null 2>&1; then DOCKER="sudo -n docker"; break; fi
  i=$((i+1))
  sleep 1
done
if [ -z "$DOCKER" ]; then
  echo "Docker 没有启动。启动 Docker 后再试；需要管理员权限时，在终端执行 sudo service docker start。" >&2
  exit 4
fi
$DOCKER compose --project-directory "$DIR" --env-file "$ENV" -p "beecodeai-{deployment}" -f "$COMPOSE" {action}
"#
    )
}

fn compose_script(action: &str) -> String {
    compose_script_for(&deployment(), action)
}

#[derive(PartialEq)]
enum ComposeOutcome {
    Done,
    NotInstalled,
}

/// 跑一条 POSIX shell 脚本（Windows 走 WSL），返回退出码与 stderr。
fn run_script(script: &str) -> Result<(i32, String), String> {
    #[cfg(windows)]
    let mut command = {
        let mut cmd = hidden_command(std::ffi::OsStr::new("wsl.exe"));
        cmd.args(["-e", "sh", "-lc", script]);
        cmd
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-lc", script]);
        cmd
    };
    let output = command
        .output()
        .map_err(|error| format!("无法执行本机服务端命令：{error}"))?;
    Ok((
        output.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&output.stderr).trim().to_owned(),
    ))
}

fn run_compose(action: &str) -> Result<ComposeOutcome, String> {
    let (code, stderr) = run_script(&compose_script(action))?;
    match code {
        0 => Ok(ComposeOutcome::Done),
        // 3 = 没装过：停止当作已经是停止状态，启动另行报错。
        3 => Ok(ComposeOutcome::NotInstalled),
        _ => Err(if stderr.is_empty() {
            format!("执行本机服务端 {action} 失败（退出码 {code}）")
        } else {
            stderr
        }),
    }
}

/// 等 health 就绪；地址读法与 read_status 一致（两条 env 路径、两个键名）。
fn wait_ready(timeout: Duration) -> Result<(), String> {
    let url = read_env_text()
        .map(|text| parse_env(&text))
        .and_then(|vars| first_value(&vars, &["PUBLIC_URL", "BEECODEAI_SERVER_PUBLIC_URL"]))
        .ok_or_else(|| "本机服务端的配置里没有访问地址".to_owned())?;
    let deadline = Instant::now() + timeout;
    loop {
        if health(&url).map(|item| item.ready).unwrap_or(false) {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "服务端没有在 {} 秒内启动完成，请点「重新安装」",
                timeout.as_secs()
            ));
        }
        std::thread::sleep(Duration::from_secs(1));
    }
}

/// 停止本机服务端：停容器，保留容器与数据卷；没装过等于已经是停止状态。
#[tauri::command(async)]
pub fn local_server_stop() -> Result<LocalServerStatus, String> {
    run_compose("stop")?;
    Ok(read_status(detect()))
}

/// 启动本机服务端：按 compose 声明的终态拉起，等 health 就绪才返回。
#[tauri::command(async)]
pub fn local_server_start() -> Result<LocalServerStatus, String> {
    if run_compose("up -d")? == ComposeOutcome::NotInstalled {
        // 没装过不是错误：WSL 停着时界面读不到安装状态，点「启动」先拉起 WSL 才知道真相。
        // 返回最新状态，页面直接落到「未安装 + 一键安装」，不弹一条误导的错误。
        return Ok(read_status(detect()));
    }
    wait_ready(Duration::from_secs(60))?;
    Ok(read_status(detect()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn install_script_accepts_current_and_legacy_shebang() {
        // 站点脚本现在是 env bash；旧版是 /bin/sh；两种都要能装。
        assert!(is_install_script("#!/bin/sh\n# BeeCodeAI\n"));
        assert!(is_install_script("#!/usr/bin/env bash\n# BeeCodeAI\n"));
        // 其他解释器、或没有 BeeCodeAI 标记的页面不能当脚本执行。
        assert!(!is_install_script("#!/bin/bash\n# BeeCodeAI\n"));
        assert!(!is_install_script("#!/bin/sh\n# other\n"));
        assert!(!is_install_script("<html>BeeCodeAI</html>"));
    }

    #[test]
    fn sidecar_path_uses_exe_dir_except_macos_bundle() {
        assert_eq!(
            sidecar_path_for(Path::new("/opt/app/beecodeai-desktop"), false),
            Some(PathBuf::from("/opt/app/install-server.sh"))
        );
        assert_eq!(
            sidecar_path_for(
                Path::new("/Applications/App.app/Contents/MacOS/beecodeai-desktop"),
                true
            ),
            Some(PathBuf::from(
                "/Applications/App.app/Contents/Resources/install-server.sh"
            ))
        );
        assert_eq!(
            sidecar_path_for(Path::new("beecodeai-desktop"), false),
            Some(PathBuf::from("install-server.sh"))
        );
    }

    #[test]
    fn resolve_install_script_prefers_packaged_for_non_prod() {
        let script = "#!/usr/bin/env bash\n# BeeCodeAI\n";
        let result = resolve_install_script("qa", Some(script.to_owned()), || {
            panic!("非 prod 不应下载站点脚本")
        });
        assert_eq!(result.unwrap(), script);
    }

    #[test]
    fn resolve_install_script_requires_packaged_for_non_prod() {
        let result = resolve_install_script("qa", None, || panic!("非 prod 不应下载站点脚本"));
        assert!(result.unwrap_err().contains("install-server.sh"));
    }

    #[test]
    fn resolve_install_script_rejects_invalid_packaged() {
        let result =
            resolve_install_script("qa", Some("<html>BeeCodeAI</html>".to_owned()), || {
                panic!("非 prod 不应下载站点脚本")
            });
        assert!(result.is_err());
    }

    #[test]
    fn resolve_install_script_uses_site_for_prod() {
        let site = "#!/usr/bin/env bash\n# BeeCodeAI\n";
        let result =
            resolve_install_script("prod", Some("<html>".to_owned()), || Ok(site.to_owned()));
        assert_eq!(result.unwrap(), site);
    }

    #[test]
    fn install_args_only_give_defaults_on_first_install() {
        let first = install_args_for("qa", false);
        assert_eq!(first[0], "--no-daemon");
        assert_eq!(first[1], "--deployment");
        assert_eq!(first[2], "qa");
        assert!(first
            .windows(2)
            .any(|pair| pair[0] == "--port" && pair[1] == PORT.to_string()));
        // 已有配置：不带 --port/--public-url，端口与地址由 config/deploy.env 说了算。
        assert_eq!(
            install_args_for("qa", true),
            vec![
                "--no-daemon".to_owned(),
                "--deployment".to_owned(),
                "qa".to_owned()
            ]
        );
        assert_eq!(install_args_for("prod", true)[2], "prod");
    }

    #[cfg(windows)]
    #[test]
    fn install_args_pass_public_url_only_on_first_install() {
        let first = install_args_for("qa", false);
        let url = format!("http://localhost:{PORT}");
        assert!(first
            .windows(2)
            .any(|pair| pair[0] == "--public-url" && pair[1] == url));
        assert!(!first.iter().any(|arg| arg.starts_with("--public-url=")));
        assert!(install_args_for("qa", true)
            .iter()
            .all(|arg| arg != "--public-url" && arg != "--port"));
    }

    #[test]
    fn deploy_port_from_falls_back_to_default() {
        assert_eq!(deploy_port_from("PORT=9631\n", PORT), 9631);
        assert_eq!(deploy_port_from("PUBLIC_URL=http://a\n", PORT), PORT);
        assert_eq!(deploy_port_from("PORT=not-a-port\n", PORT), PORT);
        assert_eq!(deploy_port_from("PORT=\n", PORT), PORT);
    }

    #[cfg(not(windows))]
    #[test]
    fn read_env_text_at_reads_config_deploy_env() {
        // 非 Windows 的 std::fs 读取分支在 Windows 机器上跑不到（那边走 wsl cat），用临时 HOME 覆盖。
        let home =
            std::env::temp_dir().join(format!("beecodeai-deploy-test-{}", std::process::id()));
        let config = home.join("deploy").join("beecodeai-qa").join("config");
        std::fs::create_dir_all(&config).expect("create config dir");
        std::fs::write(
            config.join("deploy.env"),
            "PORT=9631\nPUBLIC_URL=http://localhost:9631\n",
        )
        .expect("write deploy.env");
        let text =
            read_env_text_at_for(home.to_str().expect("utf8 home"), "qa").expect("read deploy.env");
        assert_eq!(deploy_port_from(&text, PORT), 9631);
        assert!(text.contains("PUBLIC_URL=http://localhost:9631"));
        let _ = std::fs::remove_dir_all(&home);
        // 没有配置文件时不臆造：读不到就是 None。
        let empty =
            std::env::temp_dir().join(format!("beecodeai-deploy-empty-{}", std::process::id()));
        assert!(read_env_text_at_for(empty.to_str().expect("utf8 home"), "qa").is_none());
    }

    #[test]
    fn parse_env_ignores_comments_and_crlf() {
        let vars =
            parse_env("# 注释\r\nDEPLOYMENT=prod\r\nPUBLIC_URL=http://localhost:9630\r\n\r\n");
        assert_eq!(vars.get("DEPLOYMENT").map(String::as_str), Some("prod"));
        assert_eq!(
            vars.get("PUBLIC_URL").map(String::as_str),
            Some("http://localhost:9630")
        );
    }

    #[test]
    fn first_value_prefers_known_keys() {
        let vars = parse_env("BOOTSTRAP_CODE=ABC\nBEECODEAI_SERVER_BOOTSTRAP_CODE=XYZ\n");
        assert_eq!(
            first_value(
                &vars,
                &["BOOTSTRAP_CODE", "BEECODEAI_SERVER_BOOTSTRAP_CODE"]
            ),
            Some("ABC".to_owned())
        );
        let vars = parse_env("PUBLIC_URL=\nBEECODEAI_SERVER_PUBLIC_URL=http://a\n");
        assert_eq!(
            first_value(&vars, &["PUBLIC_URL", "BEECODEAI_SERVER_PUBLIC_URL"]),
            Some("http://a".to_owned())
        );
    }

    #[test]
    fn install_ready_covers_environment_matrix() {
        // 有 Docker 在跑 + Compose：可用。
        assert!(install_ready(true, true, true, false));
        // 有 Docker 但没运行 / 没 Compose：不可用（装也起不来）。
        assert!(!install_ready(true, false, true, true));
        assert!(!install_ready(true, true, false, true));
        // 没有 Docker：站点脚本能自动装，但需要 WSL 里 sudo 免密。
        assert!(install_ready(false, false, false, true));
        assert!(!install_ready(false, false, false, false));
    }

    #[test]
    fn wsl_stopped_status_is_readable() {
        let status = wsl_stopped_status("Ubuntu-24.04".to_owned());
        let wsl = status.wsl.expect("wsl 段要保留发行版信息");
        assert!(wsl.available);
        assert!(wsl.stopped);
        assert_eq!(wsl.distro, "Ubuntu-24.04");
        // 停着时读不到安装状态，不能谎称装过或没装过。
        assert!(!status.installed);
        assert!(!status.ready);
        assert_eq!(status.docker.detail, "WSL 已停止");
        assert!(status.guidance.contains("启动"));
    }

    #[test]
    fn deploy_env_path_is_quick_installer_layout() {
        let path = deploy_env_path_for("qa");
        assert!(path.ends_with("config/deploy.env"));
        assert!(path.contains("beecodeai-qa"));
        assert_eq!(deploy_dir_for("qa"), "~/deploy/beecodeai-qa");
    }

    #[test]
    fn compose_script_matches_install_layout() {
        let script = compose_script_for("qa", "stop");
        // 环境文件只有 config/deploy.env 一处，不再有部署根 .env 兜底。
        assert!(script.contains("ENV=\"$DIR/config/deploy.env\""));
        assert!(!script.contains("$DIR/.env"));
        assert!(script.contains("beecodeai-qa"));
        assert!(script.ends_with("stop\n"));
        assert!(compose_script_for("qa", "up -d").ends_with("up -d\n"));
    }

    #[test]
    fn compose_script_waits_for_docker_with_sudo_fallback() {
        let script = compose_script("up -d");
        // WSL 冷启动竞态：先等 dockerd，再判失败；没装过用 3 区分。
        assert!(script.contains("while [ $i -lt 30 ]"));
        assert!(script.contains("sudo -n docker info"));
        assert!(script.contains("sudo -n service docker start"));
        assert!(script.contains("exit 3"));
    }
}
