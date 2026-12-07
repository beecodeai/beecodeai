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
/// 配置里读不到端口时的回落值（容器内部仍是 9630）。
const PORT: u16 = 9630;
/// 新装自动选端口时最多向后找多少个（9630–9729）。
#[cfg_attr(not(windows), allow(dead_code))]
const PORT_SCAN_LIMIT: u16 = 100;
const LOG_EVENT: &str = "local-server-log";
/// 缺 WSL2（没装 / 默认发行版是 WSL1）时的用户可见提示。
///
/// 这是本页唯一的「装不了」出口：只有 `wsl.available == false` 时才非空，前端据此把
/// 「安装并启动」换成「查看安装指引」。
const WSL2_MISSING_GUIDANCE: &str = "这台电脑还没有 WSL2，需要先完成系统设置，才能安装服务。";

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

/// 默认发行版的（名称，STATE，VERSION）。`wsl -l -v` 只读，不会把发行版拉起来。
///
/// 输出是 UTF-16LE，复用 `lan_sharing` 的解码与解析，不在这里再写一份。
///
#[cfg(windows)]
fn wsl_default() -> Option<(String, String, Option<u8>)> {
    let output = hidden_command(std::ffi::OsStr::new("wsl.exe"))
        .args(["-l", "-v"])
        .output()
        .ok()?;
    let text = crate::lan_sharing::decode_wsl_list(&output.stdout);
    crate::lan_sharing::parse_wsl_default_line(&text)
}

#[cfg(windows)]
pub(crate) fn wsl_stopped() -> bool {
    wsl_default().is_some_and(|(_, state, _)| state.eq_ignore_ascii_case("Stopped"))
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
    status
}

/// 没有可用的 WSL2（没装、进不去、或读不到发行版）：装不了，给安装指引。
///
/// `stopped` 保留真实状态：停着的发行版不读配置（读它会把 WSL 拉起来）。
#[cfg_attr(not(windows), allow(dead_code))]
fn wsl2_missing_status(distro: String, stopped: bool) -> LocalServerStatus {
    let mut status = LocalServerStatus::empty();
    status.wsl = Some(WslStatus {
        available: false,
        distro,
        stopped,
    });
    status.docker = DockerStatus {
        found: false,
        running: false,
        compose: false,
        detail: "没有可用的 WSL2".to_owned(),
    };
    status.guidance = WSL2_MISSING_GUIDANCE.to_owned();
    status
}

/// 默认发行版是 WSL1：装不了，按「还没有 WSL2」展示，并给安装指引。
#[cfg_attr(not(windows), allow(dead_code))]
fn wsl1_status(distro: String, stopped: bool) -> LocalServerStatus {
    let mut status = wsl2_missing_status(distro, stopped);
    status.docker.detail = "默认发行版是 WSL1".to_owned();
    status
}

#[cfg(windows)]
fn detect() -> LocalServerStatus {
    // 打开本机页就会走到这里。`wsl -e` 会把被系统回收的发行版重新拉起来，
    // 探测不该有这种副作用：先看只读的 `wsl -l -v`，明确停着就不进 WSL。
    if let Some((distro, state, version)) = wsl_default() {
        // 先判 WSL1：WSL1 无论运行还是停止都装不了，不能让它落到「安装并启动」。
        if version == Some(1) {
            return wsl1_status(distro, state.eq_ignore_ascii_case("Stopped"));
        }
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
            // 进不了 WSL：和「没有 WSL2」是同一件事，文案与指引必须一致。
            let mut status = wsl2_missing_status(String::new(), false);
            status.error = Some(error);
            return status;
        }
    };
    let vars = parse_env(&output);
    let distro = vars.get("distro").cloned().unwrap_or_default();
    if distro.is_empty() {
        // 探测成功但读不到发行版名：同样没有可用的 WSL2，不能给空文案。
        return wsl2_missing_status(String::new(), false);
    }
    let sudo = vars.get("sudo").cloned().unwrap_or_default();
    let has_docker = vars.get("docker").map(String::as_str) == Some("found");
    let access = vars.get("access").cloned().unwrap_or_default();
    let compose = vars.get("compose").map(String::as_str) == Some("ok");
    status.wsl = Some(WslStatus {
        available: true,
        distro,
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
    status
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
    // 10 秒：这个请求读 ready/initialized/search，服务端数据库探测预算是 5 秒，
    // 读状态的客户端超时必须大于它，否则慢库会被误判成「服务不可用」。
    let request = ureq::post(&endpoint)
        .timeout(Duration::from_secs(10))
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
    // WSL2 停着：保持原保护——读配置要进 WSL（`wsl -e`），会把发行版、Docker 和服务
    // 一起拉起来。停止状态等用户点「启动」，这里什么都不读。
    if status.wsl.as_ref().is_some_and(|wsl| wsl.stopped) {
        return status;
    }
    // 不是 WSL2（WSL1 / 没有可用发行版）：装不了，但配置里的**访问地址**是判断
    // 「保存的业务地址是不是这台机器」的唯一依据；缺了它，本机用户转 WSL1 后会被判成
    // 远程，安装指引消失（真机踩到）。没有发行版时进不去，直接返回。
    let not_installable = status.wsl.as_ref().is_some_and(|wsl| !wsl.available);
    if not_installable && status.wsl.as_ref().is_none_or(|wsl| wsl.distro.is_empty()) {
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
    if not_installable {
        // 只带地址，不标已安装、不带登录码：页面仍走「装不了 + 安装指引」。
        status.public_url = url;
        return status;
    }
    // 「装成过」只看安装器在**全流程成功**时写的 INSTALLED_BUILD_ID。
    // 安装器在装容器之前就写了 deploy.env，若按「有配置」判已装，装失败会显示成
    // 「已安装 / 已停止」，把失败藏起来、还让用户失去「安装并启动」入口。
    status.installed = first_value(&vars, &["INSTALLED_BUILD_ID"]).is_some_and(|id| !id.is_empty());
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
/// WSL 端口查询最多等多久：冷启动或发行版异常时不能把整条安装挂住。
#[cfg(windows)]
const WSL_SS_TIMEOUT: Duration = Duration::from_secs(5);

/// 从 `ss -H -ltn` 的一行里取本地监听端口。
#[cfg_attr(not(windows), allow(dead_code))]
fn parse_listening_port(line: &str) -> Option<u16> {
    // 列：LISTEN Recv-Q Send-Q Local:Port Peer:Port；本地地址总在第 4 列。
    line.split_whitespace()
        .nth(3)?
        .rsplit(':')
        .next()?
        .parse()
        .ok()
}

/// 从起点向后挑第一个空闲端口；100 个都被占用时返回可诊断的错误。
#[cfg_attr(not(windows), allow(dead_code))]
fn pick_free_port<F>(start: u16, limit: u16, mut is_free: F) -> Result<u16, String>
where
    F: FnMut(u16) -> bool,
{
    for offset in 0..limit {
        let Some(port) = start.checked_add(offset) else {
            break;
        };
        if is_free(port) {
            return Ok(port);
        }
    }
    Err(format!("{start} 起没有空闲端口；先释放一个端口再重试"))
}

/// 有界地跑一条命令：超时、启动失败或读不到输出都返回错误，由调用方按「读不到」处理。
#[cfg_attr(not(windows), allow(dead_code))]
fn output_with_timeout(
    command: &mut Command,
    timeout: Duration,
) -> Result<std::process::Output, String> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("无法执行 WSL 端口查询：{error}"))?;
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                return child
                    .wait_with_output()
                    .map_err(|error| format!("读取 WSL 端口查询结果失败：{error}"))
            }
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("WSL 端口查询超时".to_owned());
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(10)),
            Err(error) => return Err(format!("等待 WSL 端口查询失败：{error}")),
        }
    }
}

/// WSL 里正在监听的本地端口；`ss` 缺失、命令失败或超时都返回 None（跳过 WSL 侧检测）。
#[cfg(windows)]
fn wsl_listening_ports() -> Option<Vec<u16>> {
    let mut command = hidden_command(std::ffi::OsStr::new("wsl.exe"));
    command.args(["-e", "ss", "-H", "-ltn"]);
    let output = output_with_timeout(&mut command, WSL_SS_TIMEOUT).ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    Some(text.lines().filter_map(parse_listening_port).collect())
}

/// Windows 侧只绑 127.0.0.1 判断占用；WSL 侧监听表读不到时只看 Windows 侧。
#[cfg(windows)]
fn detect_free_port() -> Result<u16, String> {
    let wsl_ports = wsl_listening_ports();
    pick_free_port(PORT, PORT_SCAN_LIMIT, |port| {
        std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()
            && wsl_ports
                .as_ref()
                .is_none_or(|ports| !ports.contains(&port))
    })
}

/// 安装器参数。`existing` = 部署根下已经有 `config/deploy.env`：
/// 这时端口与访问地址**以配置为准**（不带 `--port`/`--public-url`，安装器沿用配置里的值），
/// 避免 App 把用户改过的端口或对外地址覆盖回去；只有首次安装才给平台默认值。
/// 安装参数：`--port` / `--public-url` 是**显式覆盖**，只在配置里还没有对应值时才补默认。
///
/// 不能按「装成过 / 没装成过」决定：首装失败时配置里可能已经存了用户填过的端口和地址，
/// 再传一次默认值会把它们覆盖掉。
fn install_args_for_port(
    deployment: &str,
    config: Option<&BTreeMap<String, String>>,
    port: Option<u16>,
) -> Vec<String> {
    let mut args = vec![
        "--no-daemon".to_owned(),
        "--deployment".to_owned(),
        deployment.to_owned(),
    ];
    let Some(port) = port else {
        return args;
    };
    let has = |key: &str| {
        config
            .and_then(|vars| first_value(vars, &[key]))
            .is_some_and(|value| !value.is_empty())
    };
    if !has("PORT") {
        args.push("--port".to_owned());
        args.push(port.to_string());
        if !has("PUBLIC_URL") {
            // 安装脚本只解析空格分隔的参数；传 `--public-url=...` 会被当成未知参数。
            args.push("--public-url".to_owned());
            args.push(format!("http://localhost:{port}"));
        }
    }
    args
}

fn install_args_for(
    deployment: &str,
    config: Option<&BTreeMap<String, String>>,
) -> Result<Vec<String>, String> {
    #[cfg(windows)]
    {
        return Ok(install_args_for_port(
            deployment,
            config,
            Some(detect_free_port()?),
        ));
    }
    #[cfg(not(windows))]
    {
        Ok(install_args_for_port(deployment, config, None))
    }
}

fn install_args(config: Option<&BTreeMap<String, String>>) -> Result<Vec<String>, String> {
    install_args_for(&deployment(), config)
}

/// Windows：以 root 跑安装器，脚本放在 **root 创建、用户不可写** 的临时目录里。
///
/// 为什么不用固定的 /tmp 文件名：本地用户能预创建或替换同名文件，root 执行它等于提权。
/// 这里用 `mktemp -d`（0700 起、随机名）→ 放开成 0755 + 脚本 0644（降权后的用户要能读），
/// 结束后由外层 shell 删除；安装器内部的 `exec sudo -u` 只替换自己，外层照常收尾。
const WINDOWS_INSTALL_WRAPPER: &str = r#"set -eu
d=$(mktemp -d /tmp/beecodeai-install.XXXXXX)
trap 'rm -rf "$d"' EXIT
chmod 755 "$d"
cat >"$d/install.sh"
chmod 644 "$d/install.sh"
bash "$d/install.sh" "$@"
"#;

/// 安装器的独立参数：`--run-as` 在前，其余原样。由调用方作为 argv 传给 wsl.exe。
#[cfg_attr(not(windows), allow(dead_code))]
fn windows_install_args(user: &str, args: &[String]) -> Vec<String> {
    let mut all = vec!["--run-as".to_owned(), user.to_owned()];
    all.extend(args.iter().cloned());
    all
}

#[cfg(windows)]
fn wsl_default_user() -> Result<String, String> {
    let output = hidden_command(std::ffi::OsStr::new("wsl.exe"))
        .args(["-e", "id", "-un"])
        .output()
        .map_err(|error| format!("读取 WSL 默认用户失败：{error}"))?;
    let user = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if !output.status.success() || user.is_empty() {
        return Err("读取 WSL 默认用户失败：请确认 WSL 已安装并能启动".to_owned());
    }
    Ok(user)
}

fn spawn_installer(
    script: &str,
    args: &[String],
) -> Result<(std::process::Child, Option<std::path::PathBuf>), String> {
    #[cfg(windows)]
    {
        // 以 root 跑：脚本先落盘（安装脚本会检查 $0 是文件，不能直接 bash -s），
        // 再由安装器自己切回默认用户继续装。
        let user = wsl_default_user()?;
        let install_args = windows_install_args(&user, args);
        let mut cmd = hidden_command(std::ffi::OsStr::new("wsl.exe"));
        // `bash -lc <固定脚本> <$0> <参数…>`：脚本是常量，用户名与参数走独立 argv，
        // 不参与 root shell 的语法解析。
        cmd.args(["-u", "root", "-e", "bash", "-lc", WINDOWS_INSTALL_WRAPPER])
            .arg("beecodeai-install")
            .args(&install_args)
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

/// 失败详情保留的最近行数：覆盖安装器打印的 60 行容器日志 + 进度/失败提示。
const DETAIL_TAIL_LINES: usize = 120;

fn tail_text(lines: &[String]) -> String {
    lines
        .iter()
        .rev()
        .take(DETAIL_TAIL_LINES)
        .rev()
        .cloned()
        .collect::<Vec<_>>()
        .join("\n")
}

fn run_install(app: &tauri::AppHandle) -> Result<LocalServerStatus, CommandError> {
    let script = install_script().map_err(CommandError::from)?;
    // 端口/地址已有值就以配置为准：只在缺键时补默认，绝不覆盖用户已保存的值。
    let config = read_env_text().map(|text| parse_env(&text));
    emit_line(app, "开始安装本机服务端…");
    let args = install_args(config.as_ref()).map_err(CommandError::from)?;
    let (mut child, script_path) = spawn_installer(&script, &args).map_err(CommandError::from)?;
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
        .map_err(|error| CommandError::new("internal_error", format!("等待安装结束失败：{error}")))?;
    if let Some(path) = script_path {
        let _ = std::fs::remove_file(path);
    }

    if !exit.success() {
        let lines = tail.lock().map(|lines| lines.clone()).unwrap_or_default();
        let detail = tail_text(&lines);
        // 退出码 4 是安装器给的界面信号（环境不支持托管 Docker）：带上稳定 token，
        // 前端据此显示统一的说明 + 安装指引，而不是一条泛化的失败。
        if exit.code() == Some(EXIT_ENV_UNSUPPORTED) {
            return Err(CommandError::new(ENV_UNSUPPORTED_TOKEN, ENV_UNSUPPORTED_TEXT));
        }
        let message = if detail.is_empty() {
            format!("安装脚本退出码 {exit}")
        } else {
            detail
        };
        return Err(CommandError::new("install_failed", message));
    }
    Ok(read_status(detect()))
}

fn push_tail(tail: &Arc<Mutex<Vec<String>>>, line: &str) {
    if let Ok(mut lines) = tail.lock() {
        lines.push(line.to_owned());
        if lines.len() > DETAIL_TAIL_LINES {
            lines.remove(0);
        }
    }
}

#[tauri::command]
pub async fn local_server_install(
    app: tauri::AppHandle,
) -> Result<LocalServerStatus, CommandError> {
    if INSTALLING.swap(true, Ordering::SeqCst) {
        return Err(CommandError::new("installing", "正在安装，请稍候"));
    }
    let joined = tauri::async_runtime::spawn_blocking(move || run_install(&app))
        .await
        .map_err(|error| CommandError::new("internal_error", format!("安装任务失败：{error}")));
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
# WSL 冷启动 / Docker 没启动：免密 sudo 可用时先启动 Docker 服务，再等它就绪。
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

/// 命令错误：把「本次操作的业务结果」用稳定 code 传给前端，不靠中文或刷新后的状态推断。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandError {
    pub code: String,
    pub message: String,
}

impl CommandError {
    fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_owned(),
            message: message.into(),
        }
    }
}

impl From<String> for CommandError {
    fn from(message: String) -> Self {
        Self::new("internal_error", message)
    }
}

/// 安装器用这个退出码表示「环境不支持托管 Docker」（普通失败是 1）。
pub const EXIT_ENV_UNSUPPORTED: i32 = 4;
/// 「环境不支持托管 Docker」的稳定错误 token（前端按它渲染指引，不匹配中文）。
pub const ENV_UNSUPPORTED_TOKEN: &str = "env_unsupported";
/// 与安装器同一句用户文案（不含 systemd / PID 1 这类术语）。
pub const ENV_UNSUPPORTED_TEXT: &str =
    "这台电脑的 WSL 不能自动安装或启动 Docker，无法继续安装或启动服务。请改用标准 Ubuntu 的 WSL2 环境后重试；需要帮助可以查看安装指引。";

/// Windows 启动链路的 Docker 准备结果。
#[cfg(windows)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DockerReady {
    /// 默认用户已经能用 Docker。
    Usable,
    /// 由 root 拉起了 Docker 服务。
    Started,
    /// 环境不支持托管 Docker（例如 WSL 没开 systemd），需要停下来给用户提示。
    EnvUnsupported,
    /// 环境能托管，但这次没启动起来：按普通失败处理。
    StartFailed,
}

/// 启动前的环境判定：不能为了「让 Docker 起来」去重启 WSL，也不裸起无人托管的 dockerd。
#[cfg(windows)]
fn wsl_systemd_missing() -> bool {
    hidden_command(std::ffi::OsStr::new("wsl.exe"))
        .args([
            "-e",
            "sh",
            "-lc",
            "ps -p 1 -o comm= 2>/dev/null | tr -d '[:space:]'",
        ])
        .output()
        .map(|output| {
            let pid1 = String::from_utf8_lossy(&output.stdout).trim().to_owned();
            !pid1.is_empty() && pid1 != "systemd"
        })
        .unwrap_or(false)
}

/// 启动本机服务前准备 Docker：能用就不动；不能托管就报「环境不支持」。
#[cfg(windows)]
fn ensure_docker_running() -> DockerReady {
    let usable = hidden_command(std::ffi::OsStr::new("wsl.exe"))
        .args(["-e", "sh", "-lc", "docker info >/dev/null 2>&1"])
        .status()
        .map(|status| status.success())
        .unwrap_or(false);
    if usable {
        return DockerReady::Usable;
    }
    // 环境不支持托管时，原路径什么都拉不起来，直接给出可区分的信号。
    if wsl_systemd_missing() {
        return DockerReady::EnvUnsupported;
    }
    let _ = hidden_command(std::ffi::OsStr::new("wsl.exe"))
        .args([
            "-u",
            "root",
            "-e",
            "bash",
            "-lc",
            "systemctl enable --now docker >/dev/null 2>&1 || service docker start >/dev/null 2>&1 || true",
        ])
        .status();
    let now_usable = hidden_command(std::ffi::OsStr::new("wsl.exe"))
        .args(["-e", "sh", "-lc", "docker info >/dev/null 2>&1"])
        .status()
        .map(|status| status.success())
        .unwrap_or(false);
    if now_usable {
        DockerReady::Started
    } else {
        // 环境本身支持托管，只是这次没起来：按普通启动失败处理，别让用户去换环境。
        DockerReady::StartFailed
    }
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
pub fn local_server_start() -> Result<LocalServerStatus, CommandError> {
    // 只有启动链路准备 Docker；停止/退出保持原行为（v10）。
    // 环境不支持托管时必须在 compose 之前停：否则会白等 30 秒再报一条泛化的 compose 错误。
    // 先看装没装过：没装过就按「未安装 + 一键安装」返回，不去碰 Docker，
    // 免得用户在一台没装过的机器上先看到一条 Docker 环境错误。
    if read_env_text()
        .map(|text| parse_env(&text))
        .is_none_or(|vars| first_value(&vars, &["INSTALLED_BUILD_ID"]).is_none_or(|id| id.is_empty()))
    {
        return Ok(read_status(detect()));
    }
    #[cfg(windows)]
    match ensure_docker_running() {
        DockerReady::EnvUnsupported => {
            return Err(CommandError::new(ENV_UNSUPPORTED_TOKEN, ENV_UNSUPPORTED_TEXT))
        }
        DockerReady::StartFailed => {
            return Err(CommandError::new(
                "docker_start_failed",
                "Docker 没有启动起来，请稍后重试",
            ))
        }
        DockerReady::Usable | DockerReady::Started => {}
    }
    if run_compose("up -d").map_err(CommandError::from)? == ComposeOutcome::NotInstalled {
        // 没装过不是错误：WSL 停着时界面读不到安装状态，点「启动」先拉起 WSL 才知道真相。
        // 返回最新状态，页面直接落到「未安装 + 一键安装」，不弹一条误导的错误。
        return Ok(read_status(detect()));
    }
    wait_ready(Duration::from_secs(60)).map_err(CommandError::from)?;
    Ok(read_status(detect()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tail_text_keeps_recent_container_log_lines() {
        // 安装器最多打印 60 行容器日志；详情要完整保留，不能在 8 行处截断。
        let lines: Vec<String> = (1..=DETAIL_TAIL_LINES + 20)
            .map(|index| format!("line {index}"))
            .collect();
        let text = tail_text(&lines);

        assert_eq!(text.lines().count(), DETAIL_TAIL_LINES);
        assert!(text.starts_with(&format!("line {}", lines.len() - DETAIL_TAIL_LINES + 1)));
        assert!(text.ends_with(&format!("line {}", lines.len())));
    }

    #[test]
    fn health_waits_for_a_slow_server_beyond_three_seconds() {
        // 真实路径回归：服务端数据库探测预算 5 秒，读状态的客户端超时必须大于它。
        // 这里起一个 5 秒后才回响应的服务：旧的 3 秒超时会返回 None（界面判「服务不可用」），
        // 10 秒超时必须读到 ready。
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::time::{Duration, Instant};

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                std::thread::sleep(Duration::from_secs(5));
                let body = r#"{"ready":true,"initialized":false,"search":{"state":"normal"}}"#;
                let response = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });

        let started = Instant::now();
        let health = health(&format!("http://{addr}")).expect("10 秒超时内必须读到 health");
        assert!(health.ready);
        assert!(
            started.elapsed() >= Duration::from_secs(4),
            "必须真的等到慢服务端（否则测的不是超时放宽）"
        );
    }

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

    #[cfg(not(windows))]
    #[test]
    fn install_args_leave_port_to_installer_on_non_windows() {
        // macOS/Linux 桌面不传端口和地址，交给安装器自动选。
        assert_eq!(
            install_args_for("qa", None).unwrap(),
            vec![
                "--no-daemon".to_owned(),
                "--deployment".to_owned(),
                "qa".to_owned()
            ]
        );
        let mut configured = BTreeMap::new();
        configured.insert("PORT".to_owned(), "9631".to_owned());
        configured.insert("PUBLIC_URL".to_owned(), "http://localhost:9631".to_owned());
        assert_eq!(
            install_args_for("qa", Some(&configured)).unwrap(),
            vec![
                "--no-daemon".to_owned(),
                "--deployment".to_owned(),
                "qa".to_owned()
            ]
        );
        assert_eq!(
            install_args_for("prod", Some(&configured)).unwrap()[2],
            "prod"
        );
    }

    #[test]
    fn install_args_pass_detected_port_only_on_first_install() {
        let base = vec![
            "--no-daemon".to_owned(),
            "--deployment".to_owned(),
            "qa".to_owned(),
        ];
        let first = install_args_for_port("qa", None, Some(9631));
        assert!(first
            .windows(2)
            .any(|pair| pair[0] == "--port" && pair[1] == "9631"));
        assert!(first
            .windows(2)
            .any(|pair| pair[0] == "--public-url" && pair[1] == "http://localhost:9631"));
        assert!(!first.iter().any(|arg| arg.starts_with("--public-url=")));

        // 配置里已有端口和地址：不再传，避免覆盖用户已保存的值。
        let mut configured = BTreeMap::new();
        configured.insert("PORT".to_owned(), "9631".to_owned());
        configured.insert("PUBLIC_URL".to_owned(), "http://localhost:9631".to_owned());
        assert_eq!(
            install_args_for_port("qa", Some(&configured), Some(9631)),
            base
        );

        // 只有 ID、缺端口和地址（首装失败重试）：仍要补默认值。
        let mut id_only = BTreeMap::new();
        id_only.insert("BEECODEAI_SERVER_ID".to_owned(), "abc".to_owned());
        let retry = install_args_for_port("qa", Some(&id_only), Some(9632));
        assert!(retry
            .windows(2)
            .any(|pair| pair[0] == "--port" && pair[1] == "9632"));
    }

    #[test]
    fn parse_listening_port_reads_ipv4_and_ipv6_addresses() {
        assert_eq!(
            parse_listening_port("LISTEN 0 4096 0.0.0.0:9630 0.0.0.0:*"),
            Some(9630)
        );
        assert_eq!(
            parse_listening_port("LISTEN 0 4096 [::]:9631 [::]:*"),
            Some(9631)
        );
        assert_eq!(
            parse_listening_port("LISTEN 0 4096 127.0.0.53%lo:53 0.0.0.0:*"),
            Some(53)
        );
        assert_eq!(
            parse_listening_port("State Recv-Q Send-Q Local Address:Port Peer Address:Port"),
            None
        );
    }

    #[test]
    fn pick_free_port_skips_listening_candidates() {
        let busy = [9630, 9631];
        assert_eq!(
            pick_free_port(PORT, PORT_SCAN_LIMIT, |port| !busy.contains(&port)),
            Ok(9632)
        );
        assert_eq!(
            pick_free_port(PORT, PORT_SCAN_LIMIT, |_| false).unwrap_err(),
            "9630 起没有空闲端口；先释放一个端口再重试"
        );
    }

    #[cfg(unix)]
    #[test]
    fn output_with_timeout_kills_hung_command() {
        let mut command = Command::new("sleep");
        command.arg("10");
        let started = Instant::now();
        let result = output_with_timeout(&mut command, Duration::from_millis(100));
        assert!(result.is_err(), "超时必须返回错误，不能挂住安装");
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "超时后要立即返回，实际等待 {:?}",
            started.elapsed()
        );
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
    fn wsl_stopped_status_is_readable() {
        let status = wsl_stopped_status("Ubuntu-24.04".to_owned());
        let wsl = status.wsl.expect("wsl 段要保留发行版信息");
        assert!(wsl.available);
        assert!(wsl.stopped);
        assert_eq!(wsl.distro, "Ubuntu-24.04");
        // 停着时读不到安装状态，不能谎称装过或没装过。
        assert!(!status.installed);
        assert_eq!(status.docker.detail, "WSL 已停止");
        // WSL2 停止仍可一键安装（点安装会拉起 WSL），不给「装不了」的提示。
        assert!(status.guidance.is_empty());
    }

    #[test]
    fn windows_install_uses_fixed_wrapper_and_argv() {
        let args = windows_install_args(
            "tester",
            &[
                "--no-daemon".to_owned(),
                "--deployment".to_owned(),
                "prod".to_owned(),
            ],
        );
        // 用户名与参数是独立 argv，不拼进 root shell 源码。
        assert_eq!(
            args,
            vec!["--run-as", "tester", "--no-daemon", "--deployment", "prod"]
        );
        // wrapper 是常量：随机目录、降权后可读、EXIT trap 清理、参数只经 "$@" 转交。
        assert!(WINDOWS_INSTALL_WRAPPER.contains("d=$(mktemp -d /tmp/beecodeai-install.XXXXXX)"));
        assert!(!WINDOWS_INSTALL_WRAPPER.contains("/tmp/beecodeai-local-server-install.sh"));
        assert!(WINDOWS_INSTALL_WRAPPER.contains("chmod 755 \"$d\""));
        assert!(WINDOWS_INSTALL_WRAPPER.contains("chmod 644 \"$d/install.sh\""));
        assert!(WINDOWS_INSTALL_WRAPPER.contains("trap 'rm -rf \"$d\"' EXIT"));
        assert!(WINDOWS_INSTALL_WRAPPER.contains("bash \"$d/install.sh\" \"$@\""));
        // 调用方数据不出现在 wrapper 里。
        assert!(!WINDOWS_INSTALL_WRAPPER.contains("tester"));
    }

    #[test]
    fn real_wsl1_output_is_detected_as_not_installable() {
        // 真机真实输出（UTF-16LE）：默认发行版是 WSL1，且处于 Stopped。
        let captured = "  NAME            STATE           VERSION\r\n* Ubuntu-QA       Stopped         1\r\n  Ubuntu-24.04    Stopped         2\r\n";
        let bytes: Vec<u8> = captured
            .encode_utf16()
            .flat_map(|unit| unit.to_le_bytes())
            .collect();
        let text = crate::lan_sharing::decode_wsl_list(&bytes);
        let (distro, state, version) =
            crate::lan_sharing::parse_wsl_default_line(&text).expect("解析默认发行版");
        assert_eq!(distro, "Ubuntu-QA");
        assert_eq!(state, "Stopped");
        assert_eq!(version, Some(1), "真实输出里的 VERSION 列要读到");
        // 版本优先于 Stopped：WSL1 停止也按「装不了」处理。
        let status = wsl1_status(distro, false);
        assert!(!status.wsl.as_ref().unwrap().available);
        assert_eq!(status.guidance, WSL2_MISSING_GUIDANCE);
    }

    #[test]
    fn read_status_does_not_touch_stopped_wsl() {
        // WSL2 停着：保持 v10 的「不读配置、不唤醒」。读配置要进 WSL（`wsl -e`），
        // 会顺带把发行版、Docker 和服务拉起来。
        let status = read_status(wsl_stopped_status("Ubuntu-24.04".to_owned()));
        assert!(!status.installed);
        assert!(status.public_url.is_none());
        assert!(status.guidance.is_empty());
        assert!(status.wsl.as_ref().unwrap().stopped);
    }

    #[test]
    fn read_status_does_not_touch_stopped_wsl1() {
        // 停着的 WSL1：装不了，但也不能为了读地址把它拉起来。
        let status = read_status(wsl1_status("Ubuntu-QA".to_owned(), true));
        assert!(!status.installed);
        assert!(status.public_url.is_none(), "停着的 WSL1 不该读配置");
        assert_eq!(status.guidance, WSL2_MISSING_GUIDANCE);
    }

    #[test]
    fn read_status_keeps_wsl1_state_uninstalled() {
        // 真机踩到的路径：WSL1 被正确识别后，read_status 仍去读转换前留下的配置，
        // 把页面覆盖成「已安装 + 已停止」，安装指引消失。这里固化「不读」。
        let status = read_status(wsl1_status("Ubuntu-QA".to_owned(), false));
        assert!(!status.installed, "WSL1 不能被标成已安装");
        assert_eq!(status.guidance, WSL2_MISSING_GUIDANCE);
        assert!(!status.wsl.as_ref().unwrap().available);
    }

    #[test]
    fn wsl1_status_is_not_installable_and_has_guidance() {
        let status = wsl1_status("Ubuntu-20.04".to_owned(), false);
        let wsl = status.wsl.expect("wsl 段要保留发行版信息");
        // WSL1 装不了：前端靠 available=false 换成「查看安装指引」。
        assert!(!wsl.available);
        assert!(!wsl.stopped);
        assert_eq!(status.guidance, WSL2_MISSING_GUIDANCE);
        assert_eq!(status.docker.detail, "默认发行版是 WSL1");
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
