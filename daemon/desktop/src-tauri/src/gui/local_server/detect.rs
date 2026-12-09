//! WSL/发行版/Docker 运行环境探测，以及本机局域网地址。
//!
//! 来源：拆分前的 `gui/local_server.rs` 第 127–370、659–671 行，逐行搬移，未改行为。

use std::process::Command;
#[cfg(windows)]
use std::io::Write;
#[cfg(windows)]
use std::io::{BufRead, BufReader};
#[cfg(windows)]
use crate::platform::hidden_command;

use super::*;

#[cfg(windows)]
use super::status::{
    deploy_port, deploy_port_from, env_present, first_value, health, is_loopback_url, parse_env,
    read_env_text, read_status, Health,
};
/// 运行一条命令并取 UTF-8 输出（Windows 下不弹控制台窗口）。
#[cfg(windows)]
pub(crate) fn run_output(command: &mut Command) -> Result<String, String> {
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
pub(crate) fn command_label(command: &Command) -> String {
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
pub(crate) fn wsl(command: &str) -> Result<String, String> {
    let mut cmd = hidden_command(std::ffi::OsStr::new("wsl.exe"));
    cmd.args(["-e", "sh", "-lc", command]);
    run_output(&mut cmd)
}


/// 默认发行版的（名称，STATE，VERSION）。`wsl -l -v` 只读，不会把发行版拉起来。
///
/// 输出是 UTF-16LE，复用 `lan_sharing` 的解码与解析，不在这里再写一份。
///
#[cfg(windows)]
pub(crate) fn wsl_default() -> Option<(String, String, Option<u8>)> {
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
pub(crate) fn wsl_stopped_status(distro: String) -> LocalServerStatus {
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
pub(crate) fn wsl2_missing_status(distro: String, stopped: bool) -> LocalServerStatus {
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
pub(crate) fn wsl1_status(distro: String, stopped: bool) -> LocalServerStatus {
    let mut status = wsl2_missing_status(distro, stopped);
    status.docker.detail = "默认发行版是 WSL1".to_owned();
    status
}


#[cfg(windows)]
pub(crate) fn detect() -> LocalServerStatus {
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
pub(crate) fn docker_binary() -> Option<String> {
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
pub(crate) fn detect() -> LocalServerStatus {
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
