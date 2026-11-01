//! 本机服务端：环境检测、一键安装、读取访问地址与登录码。
//!
//! Windows 没有原生 Docker 路径：安装脚本在 WSL2 的默认发行版里跑；macOS 直接跑。
//! 检测口径与安装脚本保持一致（Docker + Compose；当前用户没权限但 sudo 可用也算可用）。

use std::collections::BTreeMap;
#[cfg(windows)]
use std::io::Write;
use std::io::{BufRead, BufReader};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::Emitter;

#[cfg(windows)]
use crate::platform::hidden_command;

/// 与用户手敲的安装命令同一条（站点脚本，服务端 + PostgreSQL + Meilisearch）。
const INSTALL_URL: &str = "https://code.ezboti.com/install.sh";
const DEPLOYMENT: &str = "default";
const PORT: u16 = 9630;
const LOG_EVENT: &str = "local-server-log";

static INSTALLING: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerStatus {
    pub found: bool,
    pub running: bool,
    pub compose: bool,
    pub needs_sudo: bool,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WslStatus {
    pub available: bool,
    pub distro: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalServerStatus {
    pub platform: String,
    pub supported: bool,
    pub ready: bool,
    pub guidance: String,
    pub wsl: Option<WslStatus>,
    pub docker: DockerStatus,
    pub installed: bool,
    pub running: bool,
    pub initialized: Option<bool>,
    pub search_state: Option<String>,
    pub server_build_id: Option<String>,
    pub public_url: Option<String>,
    /// 只有本机能访问（Windows 的 WSL NAT 没暴露到局域网）。
    pub local_only: bool,
    pub bootstrap_code: Option<String>,
    pub deployment: String,
    pub env_path: String,
    pub error: Option<String>,
}

impl LocalServerStatus {
    fn empty() -> Self {
        Self {
            platform: platform_name().to_owned(),
            supported: false,
            ready: false,
            guidance: String::new(),
            wsl: None,
            docker: DockerStatus {
                found: false,
                running: false,
                compose: false,
                needs_sudo: false,
                detail: String::new(),
            },
            installed: false,
            running: false,
            initialized: None,
            search_state: None,
            server_build_id: None,
            public_url: None,
            local_only: false,
            bootstrap_code: None,
            deployment: DEPLOYMENT.to_owned(),
            env_path: deploy_env_path(),
            error: None,
        }
    }
}

fn platform_name() -> &'static str {
    if cfg!(windows) {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

fn deploy_dir() -> String {
    format!("~/deploy/beecodeai-{DEPLOYMENT}")
}

fn deploy_env_path() -> String {
    format!("{}/.env", deploy_dir())
}

/// 读配置的顺序：install-quick 的 `config/deploy.env` 优先；站点旧脚本写 `.env`，
/// 后者只用于识别今天已安装的部署。两套同时存在时以新布局为准。
fn deploy_env_paths() -> [String; 2] {
    [
        format!("{}/config/deploy.env", deploy_dir()),
        deploy_env_path(),
    ]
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

#[cfg(windows)]
fn detect() -> LocalServerStatus {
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
  printf 'context=%s\n' "$(docker context show 2>/dev/null)"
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
  echo 'context='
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
                detail: error.clone(),
            });
            status.guidance = "没有检测到可用的 WSL2。先安装 WSL2：以管理员身份运行 wsl --install，重启后再回来检测。".to_owned();
            status.error = Some(error);
            return status;
        }
    };
    let vars = parse_env(&output);
    let distro = vars.get("distro").cloned().unwrap_or_default();
    let sudo = vars.get("sudo").cloned().unwrap_or_default();
    let has_docker = vars.get("docker").map(String::as_str) == Some("found");
    let access = vars.get("access").cloned().unwrap_or_default();
    let compose = vars.get("compose").map(String::as_str) == Some("ok");
    // Docker Desktop 的 WSL 集成会把容器端口发布到 Windows 宿主（局域网可达）；
    // WSL 里自装的 Docker Engine 只走 NAT，Windows 之外访问不到。
    let context = vars.get("context").cloned().unwrap_or_default();
    status.local_only = !context.starts_with("desktop");

    status.wsl = Some(WslStatus {
        available: !distro.is_empty(),
        distro: if distro.is_empty() {
            "WSL".to_owned()
        } else {
            distro
        },
        detail: String::new(),
    });
    let needs_sudo = access == "sudo";
    let running = has_docker && (access == "user" || access == "sudo");
    status.docker = DockerStatus {
        found: has_docker,
        running,
        compose,
        needs_sudo,
        detail: if !has_docker && sudo == "nopass" {
            "WSL 里没有 Docker，安装时会自动装".to_owned()
        } else if !has_docker {
            "WSL 里没有 Docker".to_owned()
        } else if running {
            String::new()
        } else {
            "Docker 在运行，但当前用户没有权限".to_owned()
        },
    };
    status.supported = true;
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
    "WSL 里还没有可用的 Docker。让当前用户在 WSL 里能免密 sudo，安装时会自动装 Docker。".to_owned()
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
    status.supported = true;
    let Some(docker) = docker_binary() else {
        status.docker = DockerStatus {
            found: false,
            running: false,
            compose: false,
            needs_sudo: false,
            detail: "没有检测到 Docker".to_owned(),
        };
        status.guidance =
            "先安装并启动 Docker Desktop 或 OrbStack，再点「重新检测」。安装完 Docker 后重试即可。"
                .to_owned();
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
        needs_sudo: false,
        detail: if running {
            String::new()
        } else {
            "Docker 已安装，但没有运行".to_owned()
        },
    };
    status.ready = running && compose;
    status.guidance = if !running {
        "Docker 没在运行。先启动 Docker Desktop 或 OrbStack，再点「重新检测」。".to_owned()
    } else if !compose {
        "Docker 缺 Compose v2，请先装好 Docker Compose v2。".to_owned()
    } else {
        String::new()
    };
    status
}

fn read_env_text() -> Option<String> {
    #[cfg(windows)]
    {
        for path in deploy_env_paths() {
            if let Ok(text) = wsl(&format!("cat {path} 2>/dev/null")) {
                if !text.trim().is_empty() {
                    return Some(text);
                }
            }
        }
        None
    }
    #[cfg(not(windows))]
    {
        let home = std::env::var("HOME").ok()?;
        for path in deploy_env_paths() {
            let path = path.replacen('~', &home, 1);
            if let Ok(text) = std::fs::read_to_string(&path) {
                return Some(text);
            }
        }
        None
    }
}

/// 解析 .env / deploy.env；注释与空行跳过，值去掉首尾空白。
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
    search_state: Option<String>,
    build_id: Option<String>,
    deployment: Option<String>,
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
        search_state: value
            .get("search")
            .and_then(|item| item.get("state"))
            .and_then(|item| item.as_str())
            .map(str::to_owned),
        build_id: text(&value, "buildId"),
        deployment: text(&value, "deployment"),
    })
}

fn read_status(mut status: LocalServerStatus) -> LocalServerStatus {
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
    status.installed = true;
    if let Some(deployment) = deployment {
        status.deployment = deployment;
    }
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
            status.search_state = health.search_state;
            status.server_build_id = health.build_id;
            if !same_deployment {
                status.error = Some("端口上的服务端属于另一个部署".to_owned());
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

fn download_install_script() -> Result<String, String> {
    let response = ureq::get(INSTALL_URL)
        .timeout(Duration::from_secs(60))
        .call()
        .map_err(|error| format!("下载安装脚本失败：{error}"))?;
    let script = response
        .into_string()
        .map_err(|error| format!("读取安装脚本失败：{error}"))?;
    if !script.starts_with("#!/bin/sh") || !script.contains("BeeCodeAI") {
        return Err("下载到的安装脚本内容不对，请稍后重试".to_owned());
    }
    Ok(script)
}

/// Windows 宿主当前走默认路由的局域网地址（UDP connect 只查路由，不发包）。
#[cfg(windows)]
fn windows_lan_ip() -> Option<String> {
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("8.8.8.8:80").ok()?;
    socket
        .local_addr()
        .ok()
        .map(|address| address.ip().to_string())
}

/// 安装时写进 PUBLIC_URL 的地址。
///
/// Docker Desktop 的 WSL 集成会把端口发布到 Windows 宿主，局域网可达，用宿主局域网 IP；
/// WSL 里自装的 Docker Engine 只走 NAT，其他设备访问不到，只能用 localhost（界面标注仅本机）。
fn install_public_url() -> Option<String> {
    #[cfg(windows)]
    {
        let context = wsl("docker context show 2>/dev/null").unwrap_or_default();
        if context.starts_with("desktop") {
            return windows_lan_ip().map(|ip| format!("http://{ip}:{PORT}"));
        }
        None
    }
    #[cfg(not(windows))]
    {
        None
    }
}

fn install_args() -> Vec<String> {
    #[allow(unused_mut)]
    let mut args = vec![
        "--no-gitea".to_owned(),
        "--deployment".to_owned(),
        DEPLOYMENT.to_owned(),
        "--port".to_owned(),
        PORT.to_string(),
    ];
    #[cfg(windows)]
    {
        let url = install_public_url().unwrap_or_else(|| format!("http://localhost:{PORT}"));
        args.push(format!("--public-url={url}"));
    }
    args
}

fn spawn_installer(
    script: &str,
) -> Result<(std::process::Child, Option<std::path::PathBuf>), String> {
    #[cfg(windows)]
    {
        // stdin 喂脚本、落盘后再执行：安装脚本会检查 $0 是文件，不能直接 bash -s。
        let command = format!(
            "cat > /tmp/beecodeai-local-server-install.sh && bash /tmp/beecodeai-local-server-install.sh {}",
            install_args().join(" ")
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
            .args(install_args())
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
    let script = download_install_script()?;
    emit_line(app, "开始安装本机服务端…");
    let (mut child, script_path) = spawn_installer(&script)?;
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

#[cfg(test)]
mod tests {
    use super::*;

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
    fn deploy_env_prefers_quick_installer_layout() {
        let paths = deploy_env_paths();
        assert!(paths[0].ends_with("config/deploy.env"));
        assert!(paths[1].ends_with(".env"));
    }
}
