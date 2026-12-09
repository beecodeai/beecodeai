//! 日志来源：日志文件列表与读取、docker、journald。
//!
//! 来源：拆分前的 `gui/diagnostic_logs.rs` 第 547–872 行，逐行搬移，未改行为。

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(not(windows))]
use crate::desktop::paths::data_root_for;
#[cfg(windows)]
use crate::desktop::paths::windows_daemon_dir;

use super::*;

pub(crate) fn logs_dir(code: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        Some(windows_daemon_dir(code).join("logs"))
    }
    #[cfg(not(windows))]
    {
        data_root_for(code).map(|root| root.join("logs"))
    }
}


pub(crate) fn class_rank(name: &str) -> u8 {
    if name.contains("desktop") {
        0
    } else if name.contains("daemon") {
        1
    } else if name.contains("install") {
        2
    } else {
        3
    }
}


pub(crate) fn stream_rank(name: &str) -> u8 {
    if name.contains(".out.") {
        0
    } else if name.contains(".err.") {
        1
    } else {
        2
    }
}


pub(crate) fn file_title(name: &str) -> String {
    let label = match class_rank(name) {
        0 => "桌面端日志",
        1 => "接入器日志",
        2 => "安装日志",
        _ => "本机日志",
    };
    format!("{label} · {name}")
}


pub(crate) fn file_order(name: &str) -> (u8, u8, String) {
    (class_rank(name), stream_rank(name), name.to_owned())
}


pub(crate) fn list_log_files(dir: &Path) -> Vec<String> {
    let mut names = Vec::new();
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            if path.extension().and_then(|value| value.to_str()) != Some("log") {
                continue;
            }
            if let Some(name) = entry.file_name().to_str() {
                names.push(name.to_owned());
            }
        }
    }
    names.sort_by(|left, right| file_order(left).cmp(&file_order(right)));
    names
}


pub(crate) fn read_file_segments(code: &str) -> Vec<RawSegment> {
    let Some(dir) = logs_dir(code) else {
        return Vec::new();
    };
    list_log_files(&dir)
        .into_iter()
        .filter_map(|name| {
            let path = dir.join(&name);
            let key = format!("file:{name}");
            let title = file_title(&name);
            let metadata = match fs::metadata(&path) {
                Ok(value) => value,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    return Some(RawSegment {
                        key,
                        title,
                        bytes: 0,
                        text: String::new(),
                        truncated: false,
                        missing: true,
                        error: None,
                        oldest: None,
                        newest: None,
                    });
                }
                Err(error) => {
                    return Some(RawSegment::failure(&key, &title, 0, error.to_string()));
                }
            };
            match read_file_window(&path) {
                Ok(window) => Some(RawSegment {
                    key,
                    title,
                    bytes: metadata.len(),
                    text: window.text,
                    truncated: window.truncated,
                    missing: false,
                    error: None,
                    oldest: window.oldest,
                    newest: window.newest,
                }),
                Err(error) => Some(RawSegment::failure(
                    &key,
                    &title,
                    metadata.len(),
                    error.to_string(),
                )),
            }
        })
        .collect()
}

// ─── 来源：Docker ────────────────────────────────────────────────────────


/// 执行一段 POSIX shell：Windows 走 WSL，其它平台走 /bin/sh。
pub(crate) fn shell_command(script: &str) -> Command {
    #[cfg(windows)]
    {
        let mut command = crate::platform::hidden_command(std::ffi::OsStr::new("wsl.exe"));
        command.args(["-e", "sh", "-lc", script]);
        command
    }
    #[cfg(not(windows))]
    {
        let mut command = Command::new("/bin/sh");
        command.args(["-lc", script]);
        command
    }
}


/// 一次 docker info 探测：不重试、不启动 Docker。读日志不需要等它就绪。
pub(crate) fn docker_probe() -> Result<(), String> {
    let script = concat!(
        "if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then exit 0; fi\n",
        "if command -v docker >/dev/null 2>&1 && sudo -n docker info >/dev/null 2>&1; then exit 0; fi\n",
        "echo \"无法连接 Docker：Docker 没有运行或当前用户没有权限\" >&2\n",
        "exit 4"
    );
    collect_window(shell_command(script), PROBE_TIMEOUT).map(|_| ())
}


pub(crate) enum DockerLogError {
    Missing,
    Failed(String),
}


pub(crate) fn docker_logs(container: &str) -> Result<Window, DockerLogError> {
    let script = format!(
        "if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then D=docker;\nelif command -v docker >/dev/null 2>&1 && sudo -n docker info >/dev/null 2>&1; then D=\"sudo -n docker\";\nelse echo \"无法连接 Docker：Docker 没有运行或当前用户没有权限\" >&2; exit 4; fi\n$D logs --timestamps '{container}'"
    );
    match collect_window(shell_command(&script), DOCKER_TIMEOUT) {
        Ok(window) => Ok(window),
        Err(error) => {
            if error.contains("No such container") {
                Err(DockerLogError::Missing)
            } else {
                Err(DockerLogError::Failed(error))
            }
        }
    }
}


/// 读 Docker 日志前的环境判定。抽成可注入结构：WSL 停止分支不依赖 Windows 真机也能覆盖。
pub(crate) struct DockerEnv {
    pub(crate) wsl_stopped: bool,
    pub(crate) installed: bool,
}


pub(crate) fn read_docker_segments(code: &str) -> (Vec<RawSegment>, Vec<String>) {
    #[cfg(windows)]
    let wsl_stopped = local_server::wsl_stopped();
    #[cfg(not(windows))]
    let wsl_stopped = false;
    // 短路：WSL 停着时不调 env_present（它会 wsl cat 把发行版拉起来）。
    let installed = !wsl_stopped && local_server::env_present();
    docker_segments_with(
        code,
        DockerEnv {
            wsl_stopped,
            installed,
        },
        docker_probe,
        docker_logs,
    )
}


pub(crate) fn docker_segments_with(
    code: &str,
    env: DockerEnv,
    probe: impl Fn() -> Result<(), String>,
    logs: impl Fn(&str) -> Result<Window, DockerLogError>,
) -> (Vec<RawSegment>, Vec<String>) {
    let mut notes = Vec::new();
    if env.wsl_stopped {
        notes.push("WSL 已停止，本机服务日志读不到".to_owned());
        return (Vec::new(), notes);
    }
    if !env.installed {
        notes.push("本机服务端 · 未安装".to_owned());
        return (Vec::new(), notes);
    }
    if let Err(error) = probe() {
        return (
            vec![RawSegment::failure("docker", "本机服务日志", 0, error)],
            notes,
        );
    }

    let services = [
        (
            "server",
            "本机服务端日志",
            "本机服务端",
            format!("beecodeai-server-{code}"),
        ),
        (
            "postgres",
            "数据库日志",
            "数据库",
            format!("beecodeai-postgres-{code}"),
        ),
        (
            "meilisearch",
            "搜索日志",
            "搜索",
            format!("beecodeai-meilisearch-{code}"),
        ),
    ];
    let mut segments = Vec::new();
    for (key, label, short, container) in services {
        let title = format!("{label} · {container}");
        match logs(&container) {
            Ok(window) => segments.push(RawSegment {
                key: key.to_owned(),
                title,
                bytes: window.bytes,
                text: window.text,
                truncated: window.truncated,
                missing: false,
                error: None,
                oldest: window.oldest,
                newest: window.newest,
            }),
            Err(DockerLogError::Missing) => notes.push(format!("{short} · 没有这个容器")),
            Err(DockerLogError::Failed(error)) => {
                segments.push(RawSegment::failure(key, &title, 0, error));
            }
        }
    }
    (segments, notes)
}

// ─── 来源：Linux journald ────────────────────────────────────────────────


/// journalctl 没有条目时的占位输出；当作「没有日志」，不当成正文。
pub(crate) fn is_empty_journal(text: &str) -> bool {
    let trimmed = text.trim();
    trimmed.is_empty() || trimmed == "-- No entries --"
}


#[cfg(target_os = "linux")]
pub(crate) fn read_journal_segment(code: &str) -> Option<RawSegment> {
    let daemon = format!("beecodeai-daemon-{code}.service");
    let desktop = format!("beecodeai-desktop-{code}.service");
    let mut command = Command::new("journalctl");
    command.args([
        "-u",
        daemon.as_str(),
        "-u",
        desktop.as_str(),
        "--no-pager",
        "-o",
        "short-iso",
        "-n",
        JOURNAL_TAIL_LINES,
    ]);
    let key = "journal";
    let title = "桌面端与接入器日志 · 系统日志";
    match collect_window(command, JOURNAL_TIMEOUT) {
        // journalctl 没有匹配条目时退出码为 0、正文是 "-- No entries --"；那不是日志内容。
        Ok(window) if is_empty_journal(&window.text) => Some(RawSegment {
            key: key.to_owned(),
            title: title.to_owned(),
            bytes: 0,
            text: String::new(),
            truncated: false,
            missing: true,
            error: None,
            oldest: None,
            newest: None,
        }),
        Ok(window) => Some(RawSegment {
            key: key.to_owned(),
            title: title.to_owned(),
            bytes: window.bytes,
            text: window.text,
            truncated: window.truncated,
            missing: false,
            error: None,
            oldest: window.oldest,
            newest: window.newest,
        }),
        Err(error) => Some(RawSegment::failure(key, title, 0, error)),
    }
}

// ─── 组装 ────────────────────────────────────────────────────────────────


pub(crate) fn read_all(code: &str) -> (Vec<RawSegment>, Vec<String>) {
    let mut segments = read_file_segments(code);
    #[cfg(target_os = "linux")]
    if let Some(segment) = read_journal_segment(code) {
        segments.push(segment);
    }
    let (docker_segments, notes) = read_docker_segments(code);
    segments.extend(docker_segments);
    (segments, notes)
}
