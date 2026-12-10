//! compose 启停：docker 就绪检查、脚本执行、等待就绪与 stop/start 命令。
//!
//! 来源：拆分前的 `gui/local_server.rs` 第 991–1056、1088–1234 行，逐行搬移，未改行为。

use std::process::Command;
use std::time::{Duration, Instant};

use super::*;

use super::detect::detect;
use super::status::{first_value, health, parse_env, read_env_text, read_status};
/// 停/启用的 compose 脚本：与安装脚本同一条调用；环境文件、部署代号与 read_status 一致。
pub(crate) fn compose_script_for(deployment: &str, action: &str) -> String {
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

pub(crate) fn compose_script(action: &str) -> String {
    compose_script_for(&deployment(), action)
}

#[derive(PartialEq)]
pub(crate) enum ComposeOutcome {
    Done,
    NotInstalled,
}

/// 跑一条 POSIX shell 脚本（Windows 走 WSL），返回退出码与 stderr。
pub(crate) fn run_script(script: &str) -> Result<(i32, String), String> {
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

/// Windows 启动链路的 Docker 准备结果。
#[cfg(windows)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DockerReady {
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
pub(crate) fn wsl_systemd_missing() -> bool {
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
pub(crate) fn ensure_docker_running() -> DockerReady {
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

pub(crate) fn run_compose(action: &str) -> Result<ComposeOutcome, String> {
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
pub(crate) fn wait_ready(timeout: Duration) -> Result<(), String> {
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
        .is_none_or(|vars| {
            first_value(&vars, &["INSTALLED_BUILD_ID"]).is_none_or(|id| id.is_empty())
        })
    {
        return Ok(read_status(detect()));
    }
    #[cfg(windows)]
    match ensure_docker_running() {
        DockerReady::EnvUnsupported => {
            return Err(CommandError::new(
                ENV_UNSUPPORTED_TOKEN,
                ENV_UNSUPPORTED_TEXT,
            ))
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
