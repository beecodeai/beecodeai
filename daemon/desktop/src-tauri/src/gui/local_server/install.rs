//! 安装流程：端口扫描、安装参数、spawn 安装器与进度事件。
//!
//! 来源：拆分前的 `gui/local_server.rs` 第 672–990 行，逐行搬移，未改行为。

use std::collections::BTreeMap;
use std::process::{Command, Stdio};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::*;

use super::detect::detect;
#[cfg(windows)]
use super::detect::windows_lan_ip;
use super::script::{emit_line, install_script};
#[cfg(windows)]
use super::status::{deploy_port, deploy_port_from, env_present, health};
use super::status::{first_value, parse_env, read_env_text, read_status};
/// WSL 端口查询最多等多久：冷启动或发行版异常时不能把整条安装挂住。
#[cfg(windows)]
pub(crate) const WSL_SS_TIMEOUT: Duration = Duration::from_secs(5);

/// 从 `ss -H -ltn` 的一行里取本地监听端口。
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn parse_listening_port(line: &str) -> Option<u16> {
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
pub(crate) fn pick_free_port<F>(start: u16, limit: u16, mut is_free: F) -> Result<u16, String>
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
pub(crate) fn output_with_timeout(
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
pub(crate) fn wsl_listening_ports() -> Option<Vec<u16>> {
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
pub(crate) fn detect_free_port() -> Result<u16, String> {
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
pub(crate) fn install_args_for_port(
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

pub(crate) fn install_args_for(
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

pub(crate) fn install_args(
    config: Option<&BTreeMap<String, String>>,
) -> Result<Vec<String>, String> {
    install_args_for(&deployment(), config)
}

/// Windows：以 root 跑安装器，脚本放在 **root 创建、用户不可写** 的临时目录里。
///
/// 为什么不用固定的 /tmp 文件名：本地用户能预创建或替换同名文件，root 执行它等于提权。
/// 这里用 `mktemp -d`（0700 起、随机名）→ 放开成 0755 + 脚本 0644（降权后的用户要能读），
/// 结束后由外层 shell 删除；安装器内部的 `exec sudo -u` 只替换自己，外层照常收尾。
pub(crate) const WINDOWS_INSTALL_WRAPPER: &str = r#"set -eu
d=$(mktemp -d /tmp/beecodeai-install.XXXXXX)
trap 'rm -rf "$d"' EXIT
chmod 755 "$d"
cat >"$d/install.sh"
chmod 644 "$d/install.sh"
bash "$d/install.sh" "$@"
"#;

/// 安装器的独立参数：`--run-as` 在前，其余原样。由调用方作为 argv 传给 wsl.exe。
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn windows_install_args(user: &str, args: &[String]) -> Vec<String> {
    let mut all = vec!["--run-as".to_owned(), user.to_owned()];
    all.extend(args.iter().cloned());
    all
}

#[cfg(windows)]
pub(crate) fn wsl_default_user() -> Result<String, String> {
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

pub(crate) fn spawn_installer(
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
pub(crate) const DETAIL_TAIL_LINES: usize = 120;

pub(crate) fn tail_text(lines: &[String]) -> String {
    lines
        .iter()
        .rev()
        .take(DETAIL_TAIL_LINES)
        .rev()
        .cloned()
        .collect::<Vec<_>>()
        .join("\n")
}

pub(crate) fn run_install(app: &tauri::AppHandle) -> Result<LocalServerStatus, CommandError> {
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
    let exit = child.wait().map_err(|error| {
        CommandError::new("internal_error", format!("等待安装结束失败：{error}"))
    })?;
    if let Some(path) = script_path {
        let _ = std::fs::remove_file(path);
    }

    if !exit.success() {
        let lines = tail.lock().map(|lines| lines.clone()).unwrap_or_default();
        let detail = tail_text(&lines);
        // 退出码 4 是安装器给的界面信号（环境不支持托管 Docker）：带上稳定 token，
        // 前端据此显示统一的说明 + 安装指引，而不是一条泛化的失败。
        if exit.code() == Some(EXIT_ENV_UNSUPPORTED) {
            return Err(CommandError::new(
                ENV_UNSUPPORTED_TOKEN,
                ENV_UNSUPPORTED_TEXT,
            ));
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

pub(crate) fn push_tail(tail: &Arc<Mutex<Vec<String>>>, line: &str) {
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
