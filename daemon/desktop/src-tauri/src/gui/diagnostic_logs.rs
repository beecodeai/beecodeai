//! 桌面诊断日志：桌面端 / 接入器 / 安装日志、Docker 本机服务日志、Linux journald。
//!
//! 所有来源按同一字节窗口切：每段最多 2 MiB（头 512 KiB + 尾 1.5 MiB），按行对齐；
//! 单段读取失败只影响该段，不阻断整份导出。页面只取元信息，正文只在预览 / 导出时读。

use std::collections::VecDeque;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use chrono::{DateTime, Local, NaiveDateTime, SecondsFormat, TimeZone, Utc};
use serde::Serialize;

use super::local_server;
#[cfg(not(windows))]
use crate::desktop::paths::data_root_for;
use crate::desktop::paths::deployment;
#[cfg(windows)]
use crate::desktop::paths::windows_daemon_dir;

/// 每段导出上限（与 45531 一致）：头 512 KiB + 尾 1.5 MiB。
const CAP_BYTES: u64 = 2 * 1024 * 1024;
const HEAD_BYTES: u64 = 512 * 1024;
const TAIL_BYTES: u64 = CAP_BYTES - HEAD_BYTES;
/// 行边界最多再找 64 KiB；单行超过窗口时宁可在行内截断，不能把整行读进内存。
const LINE_SCAN_BYTES: u64 = 64 * 1024;
const PREVIEW_LINES: usize = 50;
const DOCKER_TIMEOUT: Duration = Duration::from_secs(6);
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
const JOURNAL_TIMEOUT: Duration = Duration::from_secs(8);
/// journald 只取最近这么多行，再按字节窗口切。
const JOURNAL_TAIL_LINES: &str = "20000";
/// 命令 stderr 最多保留这么多，足够放原始错误，不会被异常输出撑爆内存。
const STDERR_CAP_BYTES: usize = 64 * 1024;

// ─── 类型 ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogSegment {
    pub key: String,
    pub title: String,
    pub bytes: u64,
    pub truncated: bool,
    pub missing: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oldest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub newest: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogPreviewSegment {
    pub key: String,
    pub title: String,
    pub bytes: u64,
    pub shown_bytes: u64,
    pub truncated: bool,
    pub missing: bool,
    pub omitted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oldest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub newest: Option<String>,
    pub text: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogSnapshot {
    pub segments: Vec<LogSegment>,
    pub notes: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogPreviewSnapshot {
    pub segments: Vec<LogPreviewSegment>,
    pub notes: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportedLog {
    pub filename: String,
    pub path: String,
}

/// 原始段：正文是按 2 MiB 窗口切好的文本。
#[derive(Debug, Clone)]
struct RawSegment {
    key: String,
    title: String,
    bytes: u64,
    text: String,
    truncated: bool,
    missing: bool,
    error: Option<String>,
    oldest: Option<String>,
    newest: Option<String>,
}

impl RawSegment {
    fn failure(key: &str, title: &str, bytes: u64, error: String) -> Self {
        Self {
            key: key.to_owned(),
            title: title.to_owned(),
            bytes,
            text: String::new(),
            truncated: false,
            missing: false,
            error: Some(error),
            oldest: None,
            newest: None,
        }
    }

    fn summary(&self) -> LogSegment {
        LogSegment {
            key: self.key.clone(),
            title: self.title.clone(),
            bytes: self.bytes,
            truncated: self.truncated,
            missing: self.missing,
            error: self.error.clone(),
            oldest: self.oldest.clone(),
            newest: self.newest.clone(),
        }
    }

    fn preview(&self) -> LogPreviewSegment {
        let lines: Vec<&str> = self.text.lines().collect();
        // omitted 必须由这里给出：预览正好 50 行时，JS 无法按行数反推还有没有更早的行。
        let omitted = lines.len() > PREVIEW_LINES;
        let shown = lines[lines.len().saturating_sub(PREVIEW_LINES)..].join("\n");
        LogPreviewSegment {
            key: self.key.clone(),
            title: self.title.clone(),
            bytes: self.bytes,
            shown_bytes: shown.len() as u64,
            truncated: self.truncated,
            missing: self.missing,
            omitted,
            error: self.error.clone(),
            oldest: self.oldest.clone(),
            newest: self.newest.clone(),
            text: shown,
        }
    }
}

// ─── 窗口 ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq)]
struct Window {
    bytes: u64,
    text: String,
    truncated: bool,
    oldest: Option<String>,
    newest: Option<String>,
}

impl Window {
    fn new(bytes: u64, text: String, truncated: bool) -> Self {
        let text = strip_ansi(&text);
        Self {
            bytes,
            oldest: first_line_time(&text),
            newest: last_line_time(&text),
            text,
            truncated,
        }
    }
}

/// 头部窗口按行边界结束：最多再多读 64 KiB 找换行。
fn head_end(bytes: &[u8], head: usize) -> usize {
    let mut end = head.min(bytes.len());
    let limit = bytes.len().min(end + LINE_SCAN_BYTES as usize);
    while end < limit {
        let value = bytes[end];
        end += 1;
        if value == b'\n' {
            break;
        }
    }
    end
}

/// 尾部窗口按行边界开始：跳到下一个换行之后。
fn tail_start(bytes: &[u8], start: usize) -> usize {
    if start == 0 {
        return 0;
    }
    let mut index = start;
    let limit = bytes.len().min(start + LINE_SCAN_BYTES as usize);
    while index < limit {
        let value = bytes[index];
        index += 1;
        if value == b'\n' {
            break;
        }
    }
    index
}

fn truncation_marker(dropped: u64) -> String {
    if dropped < 1024 {
        return format!("\n…（中间已截断 {dropped} B）…\n");
    }
    format!(
        "\n…（中间已截断 {} KiB）…\n",
        (dropped as f64 / 1024.0).round() as u64
    )
}

/// 整份读的上限：头 + 尾缓冲能覆盖的全部范围（2 MiB + 两次行扫描余量）。
/// 只比 2 MiB 多一点的文件整份给出，不因为按行对齐在中间凭空丢几十 KiB。
fn whole_file_limit() -> u64 {
    CAP_BYTES + LINE_SCAN_BYTES * 2
}

fn read_file_window(path: &Path) -> std::io::Result<Window> {
    let size = fs::metadata(path)?.len();
    let mut file = fs::File::open(path)?;
    if size <= whole_file_limit() {
        let mut data = Vec::with_capacity(size as usize);
        file.read_to_end(&mut data)?;
        return Ok(Window::new(
            size,
            String::from_utf8_lossy(&data).into_owned(),
            false,
        ));
    }

    let head_len = (HEAD_BYTES + LINE_SCAN_BYTES).min(size);
    let mut head = vec![0u8; head_len as usize];
    file.read_exact(&mut head)?;

    let tail_len = (TAIL_BYTES + LINE_SCAN_BYTES).min(size);
    let tail_offset = size - tail_len;
    file.seek(SeekFrom::Start(tail_offset))?;
    let mut tail = vec![0u8; tail_len as usize];
    file.read_exact(&mut tail)?;

    let head_stop = head_end(&head, HEAD_BYTES as usize);
    let tail_index = tail_len.saturating_sub(TAIL_BYTES) as usize;
    let tail_begin = tail_start(&tail, tail_index);
    // 超过 whole_file_limit 之后，头尾之间至少隔着一个行扫描余量，dropped 一定 > 0。
    let dropped = (tail_offset as usize + tail_begin).saturating_sub(head_stop);
    let text = format!(
        "{}{}{}",
        String::from_utf8_lossy(&head[..head_stop]),
        truncation_marker(dropped as u64),
        String::from_utf8_lossy(&tail[tail_begin..])
    );
    Ok(Window::new(size, text, true))
}

/// 杀掉整棵进程树：`sh -lc` 里的 docker / sudo 是孙进程，只杀 shell 的话
/// 管道仍被它持有，读线程会一直等。子进程在 spawn 时自成一个进程组，超时就整组杀。
fn kill_tree(child: &mut Child) {
    #[cfg(unix)]
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// 把一次子进程输出按「头 + 尾」窗口收集，不把整份日志读进内存。
fn collect_window(mut command: Command, timeout: Duration) -> Result<Window, String> {
    use std::process::Stdio;

    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("无法执行：{error}"))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let shared = Arc::new(Mutex::new(StreamState::default()));

    let out_state = Arc::clone(&shared);
    let out_thread = stdout.map(|mut pipe| {
        thread::spawn(move || {
            let mut buffer = [0u8; 64 * 1024];
            loop {
                match pipe.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(read) => {
                        if let Ok(mut state) = out_state.lock() {
                            state.push(&buffer[..read]);
                        }
                    }
                    Err(_) => break,
                }
            }
        })
    });

    let err_state = Arc::clone(&shared);
    let err_thread = stderr.map(|mut pipe| {
        thread::spawn(move || {
            let mut buffer = [0u8; 8 * 1024];
            loop {
                match pipe.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(read) => {
                        if let Ok(mut state) = err_state.lock() {
                            let remain = STDERR_CAP_BYTES.saturating_sub(state.stderr.len());
                            if remain > 0 {
                                state.stderr.extend_from_slice(&buffer[..read.min(remain)]);
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
        })
    });

    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    kill_tree(&mut child);
                    break None;
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(error) => {
                kill_tree(&mut child);
                return Err(format!("等待命令失败：{error}"));
            }
        }
    };
    if let Some(handle) = out_thread {
        let _ = handle.join();
    }
    if let Some(handle) = err_thread {
        let _ = handle.join();
    }
    if timed_out {
        return Err("读取超时：命令没有响应".to_owned());
    }
    let status = status.expect("status is present unless timed out");
    let state = shared
        .lock()
        .map_err(|_| "读取命令输出失败".to_owned())?
        .clone();
    if !status.success() {
        let stderr = String::from_utf8_lossy(&state.stderr).trim().to_owned();
        return Err(if stderr.is_empty() {
            format!("命令退出码 {}", status.code().unwrap_or(-1))
        } else {
            stderr
        });
    }
    Ok(state.into_window())
}

#[derive(Debug, Default, Clone)]
struct StreamState {
    head: Vec<u8>,
    tail: VecDeque<u8>,
    total: u64,
    stderr: Vec<u8>,
}

impl StreamState {
    fn push(&mut self, chunk: &[u8]) {
        self.total += chunk.len() as u64;
        let head_cap = (HEAD_BYTES + LINE_SCAN_BYTES) as usize;
        for &byte in chunk {
            if self.head.len() < head_cap {
                self.head.push(byte);
            } else {
                self.tail.push_back(byte);
                let tail_cap = (TAIL_BYTES + LINE_SCAN_BYTES) as usize;
                while self.tail.len() > tail_cap {
                    self.tail.pop_front();
                }
            }
        }
    }

    fn into_window(self) -> Window {
        // 环形队列没丢过字节（头 + 尾就是整条流）：整份给出，不当截断。
        let complete = self.total <= (self.head.len() + self.tail.len()) as u64;
        if complete {
            let mut bytes = self.head;
            bytes.extend(self.tail);
            return Window::new(
                self.total,
                String::from_utf8_lossy(&bytes).into_owned(),
                false,
            );
        }

        let head_stop = head_end(&self.head, HEAD_BYTES as usize);
        let tail: Vec<u8> = self.tail.into_iter().collect();
        let tail_index = tail.len().saturating_sub(TAIL_BYTES as usize);
        let tail_begin = tail_start(&tail, tail_index);
        // tail 是流里最近的 TAIL_BYTES + 64 KiB；它之前的字节在 head 里，或者已被环形队列丢掉。
        let tail_offset = self.total.saturating_sub(tail.len() as u64);
        let dropped = (tail_offset as usize + tail_begin).saturating_sub(head_stop);
        let text = format!(
            "{}{}{}",
            String::from_utf8_lossy(&self.head[..head_stop]),
            truncation_marker(dropped as u64),
            String::from_utf8_lossy(&tail[tail_begin..])
        );
        Window::new(self.total, text, true)
    }
}

// ─── 时间戳 / ANSI ───────────────────────────────────────────────────────

fn to_utc(value: DateTime<Utc>) -> String {
    value.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn parse_candidate(value: &str) -> Option<String> {
    if let Ok(value) = DateTime::parse_from_rfc3339(value) {
        return Some(to_utc(value.with_timezone(&Utc)));
    }
    for format in ["%Y-%m-%d %H:%M:%S%.f%:z", "%Y-%m-%dT%H:%M:%S%.f%:z"] {
        if let Ok(value) = DateTime::parse_from_str(value, format) {
            return Some(to_utc(value.with_timezone(&Utc)));
        }
    }
    for format in ["%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%d %H:%M:%S"] {
        if let Ok(naive) = NaiveDateTime::parse_from_str(value, format) {
            if let Some(local) = Local.from_local_datetime(&naive).single() {
                return Some(to_utc(local.with_timezone(&Utc)));
            }
        }
    }
    None
}

fn parse_line_time(line: &str) -> Option<String> {
    let line = line.trim_start();
    if let Some(rest) = line.strip_prefix('[') {
        return rest.split(']').next().and_then(parse_candidate);
    }
    let mut parts = line.split_whitespace();
    let date = parts.next()?;
    // ISO 8601 的日期和时间在同一个 token 里（2026-12-06T15:05:12.412Z），不要再拼第二个 token。
    if date.len() > 10 && date.contains('T') {
        return parse_candidate(date);
    }
    let time = parts.next().filter(|value| value.contains(':'));
    let candidate = match time {
        Some(time) => {
            let mut value = format!("{date} {time}");
            if let Some(zone) = parts.next() {
                if zone.starts_with('+') || zone.starts_with('-') {
                    value.push(' ');
                    value.push_str(zone);
                } else if zone.eq_ignore_ascii_case("UTC") {
                    value.push_str(" +00:00");
                }
            }
            value
        }
        None => date.to_owned(),
    };
    parse_candidate(&candidate)
}

fn first_line_time(text: &str) -> Option<String> {
    text.lines().next().and_then(parse_line_time)
}

fn last_line_time(text: &str) -> Option<String> {
    text.lines().last().and_then(parse_line_time)
}

/// 去掉终端的 ANSI 颜色 / 控制序列；Docker 里的 Meilisearch 日志自带这些码。
fn strip_ansi(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] != 0x1b {
            out.push(bytes[index]);
            index += 1;
            continue;
        }
        if index + 1 < bytes.len() && bytes[index + 1] == b'[' {
            let mut cursor = index + 2;
            while cursor < bytes.len() && !(0x40..=0x7e).contains(&bytes[cursor]) {
                cursor += 1;
            }
            index = if cursor < bytes.len() {
                cursor + 1
            } else {
                cursor
            };
            continue;
        }
        if index + 1 < bytes.len() && bytes[index + 1] == b']' {
            let mut cursor = index + 2;
            while cursor < bytes.len() {
                if bytes[cursor] == 0x07 {
                    cursor += 1;
                    break;
                }
                if bytes[cursor] == 0x1b && cursor + 1 < bytes.len() && bytes[cursor + 1] == b'\\' {
                    cursor += 2;
                    break;
                }
                cursor += 1;
            }
            index = cursor;
            continue;
        }
        index += 2;
    }
    String::from_utf8_lossy(&out).into_owned()
}

// ─── 来源：文件 ───────────────────────────────────────────────────────────

fn logs_dir(code: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        Some(windows_daemon_dir(code).join("logs"))
    }
    #[cfg(not(windows))]
    {
        data_root_for(code).map(|root| root.join("logs"))
    }
}

fn class_rank(name: &str) -> u8 {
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

fn stream_rank(name: &str) -> u8 {
    if name.contains(".out.") {
        0
    } else if name.contains(".err.") {
        1
    } else {
        2
    }
}

fn file_title(name: &str) -> String {
    let label = match class_rank(name) {
        0 => "桌面端日志",
        1 => "接入器日志",
        2 => "安装日志",
        _ => "本机日志",
    };
    format!("{label} · {name}")
}

fn file_order(name: &str) -> (u8, u8, String) {
    (class_rank(name), stream_rank(name), name.to_owned())
}

fn list_log_files(dir: &Path) -> Vec<String> {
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

fn read_file_segments(code: &str) -> Vec<RawSegment> {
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
fn shell_command(script: &str) -> Command {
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
fn docker_probe() -> Result<(), String> {
    let script = concat!(
        "if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then exit 0; fi\n",
        "if command -v docker >/dev/null 2>&1 && sudo -n docker info >/dev/null 2>&1; then exit 0; fi\n",
        "echo \"无法连接 Docker：Docker 没有运行或当前用户没有权限\" >&2\n",
        "exit 4"
    );
    collect_window(shell_command(script), PROBE_TIMEOUT).map(|_| ())
}

enum DockerLogError {
    Missing,
    Failed(String),
}

fn docker_logs(container: &str) -> Result<Window, DockerLogError> {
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
struct DockerEnv {
    wsl_stopped: bool,
    installed: bool,
}

fn read_docker_segments(code: &str) -> (Vec<RawSegment>, Vec<String>) {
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

fn docker_segments_with(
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
fn is_empty_journal(text: &str) -> bool {
    let trimmed = text.trim();
    trimmed.is_empty() || trimmed == "-- No entries --"
}

#[cfg(target_os = "linux")]
fn read_journal_segment(code: &str) -> Option<RawSegment> {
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

fn read_all(code: &str) -> (Vec<RawSegment>, Vec<String>) {
    let mut segments = read_file_segments(code);
    #[cfg(target_os = "linux")]
    if let Some(segment) = read_journal_segment(code) {
        segments.push(segment);
    }
    let (docker_segments, notes) = read_docker_segments(code);
    segments.extend(docker_segments);
    (segments, notes)
}

fn os_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "macOS"
    } else if cfg!(windows) {
        "Windows"
    } else {
        "Linux"
    }
}

fn trim_zero(value: f64) -> String {
    let text = format!("{value:.1}");
    match text.strip_suffix(".0") {
        Some(value) => value.to_owned(),
        None => text,
    }
}

fn format_bytes(bytes: u64) -> String {
    if bytes < 1024 {
        return format!("{bytes} B");
    }
    if bytes < 1024 * 1024 {
        let value = (bytes as f64 / 1024.0 * 10.0).round() / 10.0;
        return format!("{} KiB", trim_zero(value));
    }
    let value = (bytes as f64 / 1024.0 / 1024.0 * 10.0).round() / 10.0;
    format!("{} MiB", trim_zero(value))
}

fn build_export(
    code: &str,
    client_text: &str,
    segments: &[RawSegment],
    notes: &[String],
) -> String {
    let mut out = String::new();
    out.push_str(client_text.trim_end());
    out.push_str("\n\n===== 本机日志 =====\n");
    out.push_str(&format!(
        "系统 {} · 部署 {} · 每段最多 2 MiB（头 512 KiB + 尾 1.5 MiB）\n",
        os_name(),
        code
    ));
    if !notes.is_empty() {
        out.push_str("未包含\n");
        for note in notes {
            out.push_str(&format!("- {note}\n"));
        }
    }
    if segments.is_empty() && notes.is_empty() {
        out.push_str("（没有本机日志）\n");
    }
    for segment in segments {
        out.push('\n');
        if let Some(error) = &segment.error {
            out.push_str(&format!(
                "===== {} · 读取失败 =====\n（读取失败：{}）\n",
                segment.title, error
            ));
        } else if segment.missing {
            out.push_str(&format!(
                "===== {} · 没有这个文件 =====\n（没有这个文件）\n",
                segment.title
            ));
        } else {
            let state = if segment.truncated {
                "已截断"
            } else {
                "完整"
            };
            out.push_str(&format!(
                "===== {} · {} · {} =====\n{}\n",
                segment.title,
                format_bytes(segment.bytes),
                state,
                segment.text.trim_end()
            ));
        }
    }
    out
}

// ─── Tauri 命令 ──────────────────────────────────────────────────────────

#[tauri::command(async)]
pub async fn read_diagnostic_logs() -> Result<LogSnapshot, String> {
    let joined = tauri::async_runtime::spawn_blocking(|| {
        let code = deployment()?;
        let (segments, notes) = read_all(&code);
        Ok::<_, String>(LogSnapshot {
            segments: segments.iter().map(RawSegment::summary).collect(),
            notes,
        })
    })
    .await
    .map_err(|error| format!("读取诊断日志失败：{error}"))?;
    joined
}

#[tauri::command(async)]
pub async fn read_diagnostic_log_preview() -> Result<LogPreviewSnapshot, String> {
    let joined = tauri::async_runtime::spawn_blocking(|| {
        let code = deployment()?;
        let (segments, notes) = read_all(&code);
        Ok::<_, String>(LogPreviewSnapshot {
            segments: segments.iter().map(RawSegment::preview).collect(),
            notes,
        })
    })
    .await
    .map_err(|error| format!("读取诊断日志预览失败：{error}"))?;
    joined
}

#[tauri::command(async)]
pub async fn export_diagnostic_log(
    client_text: String,
    filename: String,
) -> Result<Option<ExportedLog>, String> {
    // 先选路径再读日志：用户在保存对话框点取消时立即返回，不用先读几份大日志。
    let Some(path) = super::pick_save_path(&filename) else {
        return Ok(None);
    };
    let joined = tauri::async_runtime::spawn_blocking(move || {
        let code = deployment()?;
        let (segments, notes) = read_all(&code);
        Ok::<_, String>(build_export(&code, &client_text, &segments, &notes))
    })
    .await
    .map_err(|error| format!("导出诊断日志失败：{error}"))?;
    let text = joined?;
    fs::write(&path, text.as_bytes()).map_err(|error| format!("保存失败：{error}"))?;
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or(&filename)
        .to_owned();
    Ok(Some(ExportedLog {
        filename: name,
        path: path.to_string_lossy().into_owned(),
    }))
}

// ─── 单测 ────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "beecodeai-diagnostic-logs-{}-{tag}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn head_end_and_tail_start_align_to_lines() {
        let bytes = b"aaa\nbbb\nccc\n";
        assert_eq!(head_end(bytes, 4), 8);
        assert_eq!(head_end(bytes, 5), 8);
        assert_eq!(tail_start(bytes, 0), 0);
        assert_eq!(tail_start(bytes, 5), 8);
    }

    #[test]
    fn small_file_reads_whole_without_truncation() {
        let dir = temp_dir("small");
        let path = dir.join("daemon.log");
        fs::write(&path, "line-1\nline-2\n").unwrap();
        let window = read_file_window(&path).unwrap();
        assert!(!window.truncated);
        assert_eq!(window.bytes, 14);
        assert_eq!(window.text, "line-1\nline-2\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn large_file_keeps_head_and_tail_on_line_boundaries() {
        let dir = temp_dir("large");
        let path = dir.join("daemon.log");
        let line = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n";
        let mut content = String::new();
        for _ in 0..40000 {
            content.push_str(line);
        }
        fs::write(&path, &content).unwrap();
        let window = read_file_window(&path).unwrap();
        assert!(window.truncated);
        assert!(window.text.starts_with("0123456789"));
        assert!(window.text.ends_with(line));
        assert!(window.text.contains("中间已截断"));
        // 2 MiB 窗口 + 截断行，远小于原始 4.5 MiB。
        assert!(window.text.len() < (CAP_BYTES + 4096) as usize);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn multibyte_lines_are_not_split() {
        let dir = temp_dir("multibyte");
        let path = dir.join("daemon.log");
        let line = "中文日志一行，包含足够多的字符用于跨窗口测试。\n";
        let mut content = String::new();
        for _ in 0..60000 {
            content.push_str(line);
        }
        fs::write(&path, &content).unwrap();
        let window = read_file_window(&path).unwrap();
        assert!(window.truncated);
        assert!(!window.text.contains('\u{fffd}'));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn preview_marks_omitted_when_more_than_fifty_lines() {
        let lines: Vec<String> = (0..60).map(|index| format!("line-{index}")).collect();
        let segment = RawSegment {
            key: "test".to_owned(),
            title: "测试".to_owned(),
            bytes: 1000,
            text: lines.join("\n"),
            truncated: false,
            missing: false,
            error: None,
            oldest: None,
            newest: None,
        };
        let preview = segment.preview();
        assert!(preview.omitted);
        assert_eq!(preview.text.lines().count(), PREVIEW_LINES);
        assert!(preview.text.starts_with("line-10"));
        assert!(preview.text.ends_with("line-59"));

        let mut exact = segment.clone();
        exact.text = (0..50)
            .map(|index| format!("line-{index}"))
            .collect::<Vec<_>>()
            .join("\n");
        let preview = exact.preview();
        assert!(!preview.omitted);
        assert_eq!(preview.text.lines().count(), 50);
    }

    #[test]
    fn parses_common_log_timestamps() {
        assert_eq!(
            parse_line_time("[2026-12-06T11:31:40.120Z] [app:info] 打开诊断日志").as_deref(),
            Some("2026-12-06T11:31:40.120Z")
        );
        assert_eq!(
            parse_line_time("[2026-12-06 23:05:12.412+08:00] {\"level\":\"info\"}").as_deref(),
            Some("2026-12-06T15:05:12.412Z")
        );
        assert_eq!(
            parse_line_time("2026-12-06 23:22:54.123+08:00 [INFO] rid=app").as_deref(),
            Some("2026-12-06T15:22:54.123Z")
        );
        assert_eq!(
            parse_line_time("2026-12-06T15:05:12.412813Z {\"level\":\"info\"}").as_deref(),
            Some("2026-12-06T15:05:12.412Z")
        );
        assert_eq!(parse_line_time("no timestamp here"), None);
    }

    #[test]
    fn strips_ansi_color_codes() {
        let input = "\u{1b}[2m2026-12-06T15:05:12Z\u{1b}[0m \u{1b}[32m INFO\u{1b}[0m HTTP request";
        assert_eq!(strip_ansi(input), "2026-12-06T15:05:12Z  INFO HTTP request");
    }

    #[test]
    fn file_order_sorts_class_then_out_then_err() {
        let mut names = vec![
            "beecodeai-host-prod.out.log".to_owned(),
            "beecodeai-daemon-prod.err.log".to_owned(),
            "beecodeai-desktop-prod.out.log".to_owned(),
            "beecodeai-desktop-prod.err.log".to_owned(),
            "beecodeai-daemon-prod.out.log".to_owned(),
        ];
        names.sort_by(|left, right| file_order(left).cmp(&file_order(right)));
        assert_eq!(
            names,
            vec![
                "beecodeai-desktop-prod.out.log",
                "beecodeai-desktop-prod.err.log",
                "beecodeai-daemon-prod.out.log",
                "beecodeai-daemon-prod.err.log",
                "beecodeai-host-prod.out.log",
            ]
        );
        assert_eq!(
            file_title("beecodeai-host-prod.out.log"),
            "本机日志 · beecodeai-host-prod.out.log"
        );
    }

    #[test]
    fn formats_bytes_like_the_page() {
        assert_eq!(format_bytes(0), "0 B");
        assert_eq!(format_bytes(1023), "1023 B");
        assert_eq!(format_bytes(1024), "1 KiB");
        assert_eq!(format_bytes(1536), "1.5 KiB");
        assert_eq!(format_bytes(2 * 1024 * 1024), "2 MiB");
    }

    #[test]
    fn export_includes_manifest_notes_and_segments() {
        let segments = vec![RawSegment {
            key: "file:daemon.log".to_owned(),
            title: "接入器日志 · daemon.log".to_owned(),
            bytes: 1024,
            text: "line-1\nline-2\n".to_owned(),
            truncated: false,
            missing: false,
            error: None,
            oldest: None,
            newest: None,
        }];
        let notes = vec!["本机服务端 · 未安装".to_owned()];
        let text = build_export("prod", "===== header =====\n", &segments, &notes);
        assert!(text.starts_with("===== header =====\n\n===== 本机日志 ====="));
        assert!(text.contains("未包含\n- 本机服务端 · 未安装"));
        assert!(text.contains("===== 接入器日志 · daemon.log · 1 KiB · 完整 =====\nline-1\nline-2"));
    }

    #[test]
    fn journal_placeholder_is_treated_as_missing() {
        assert!(is_empty_journal(""));
        assert!(is_empty_journal(
            "  
 "
        ));
        assert!(is_empty_journal(
            "-- No entries --
"
        ));
        assert!(!is_empty_journal(
            "2026-12-07T01:00:00+08:00 host unit: line"
        ));
    }

    #[cfg(unix)]
    #[test]
    fn stream_window_truncates_without_buffering_everything() {
        let mut command = Command::new("/bin/sh");
        command.args([
            "-c",
            "i=1; while [ $i -le 200000 ]; do echo \"line-$i\"; i=$((i+1)); done",
        ]);
        let window = collect_window(command, Duration::from_secs(10)).unwrap();
        assert!(window.truncated);
        assert!(window.text.contains("line-1\n"));
        assert!(window.text.contains("line-200000"));
        assert!(window.text.len() < (CAP_BYTES + 4096) as usize);
    }

    #[test]
    fn docker_env_wsl_stopped_does_not_touch_docker_or_wsl() {
        let probed = std::cell::Cell::new(false);
        let (segments, notes) = docker_segments_with(
            "t1",
            DockerEnv {
                wsl_stopped: true,
                installed: false,
            },
            || {
                probed.set(true);
                Ok(())
            },
            |_| panic!("logs must not run when WSL is stopped"),
        );
        assert!(segments.is_empty());
        assert_eq!(notes, vec!["WSL 已停止，本机服务日志读不到"]);
        assert!(!probed.get(), "WSL 停着时不应该再探测 Docker");
    }

    #[test]
    fn docker_env_not_installed_reports_note_without_probe() {
        let (segments, notes) = docker_segments_with(
            "t1",
            DockerEnv {
                wsl_stopped: false,
                installed: false,
            },
            || panic!("probe must not run when server is not installed"),
            |_| panic!("logs must not run when server is not installed"),
        );
        assert!(segments.is_empty());
        assert_eq!(notes, vec!["本机服务端 · 未安装"]);
    }

    #[test]
    fn docker_probe_failure_becomes_single_error_segment() {
        let (segments, notes) = docker_segments_with(
            "t1",
            DockerEnv {
                wsl_stopped: false,
                installed: true,
            },
            || Err("无法连接 Docker：Cannot connect".to_owned()),
            |_| panic!("logs must not run when probe failed"),
        );
        assert_eq!(notes.len(), 0);
        assert_eq!(segments.len(), 1);
        assert_eq!(segments[0].key, "docker");
        assert_eq!(segments[0].title, "本机服务日志");
        assert_eq!(
            segments[0].error.as_deref(),
            Some("无法连接 Docker：Cannot connect")
        );
    }

    #[test]
    fn docker_missing_container_adds_note_and_keeps_other_segments() {
        let (segments, notes) = docker_segments_with(
            "t1",
            DockerEnv {
                wsl_stopped: false,
                installed: true,
            },
            || Ok(()),
            |container| {
                if container == "beecodeai-postgres-t1" {
                    return Err(DockerLogError::Missing);
                }
                Ok(Window::new(10, "line\n".to_owned(), false))
            },
        );
        assert_eq!(
            notes,
            vec!["数据库 · 没有这个容器"],
            "外部 PG 时只提示缺少的容器"
        );
        let titles: Vec<&str> = segments.iter().map(|item| item.title.as_str()).collect();
        assert_eq!(
            titles,
            vec![
                "本机服务端日志 · beecodeai-server-t1",
                "搜索日志 · beecodeai-meilisearch-t1"
            ]
        );
    }

    #[test]
    fn docker_read_failure_is_isolated_to_that_segment() {
        let (segments, _) = docker_segments_with(
            "t1",
            DockerEnv {
                wsl_stopped: false,
                installed: true,
            },
            || Ok(()),
            |container| {
                if container == "beecodeai-server-t1" {
                    return Err(DockerLogError::Failed("读取超时：命令没有响应".to_owned()));
                }
                Ok(Window::new(10, "line\n".to_owned(), false))
            },
        );
        assert_eq!(segments.len(), 3);
        assert_eq!(segments[0].key, "server");
        assert_eq!(segments[0].error.as_deref(), Some("读取超时：命令没有响应"));
        assert!(segments[1].error.is_none());
        assert!(segments[2].error.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn stream_window_times_out() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "sleep 5"]);
        let error = collect_window(command, Duration::from_millis(100)).unwrap_err();
        assert!(error.contains("超时"));
    }

    // 超时必须是硬上界：sh -lc 里的 docker / sudo 是孙进程，只杀 shell 的话管道还在它手里。
    #[cfg(unix)]
    #[test]
    fn timeout_kills_grandchild_holding_stdout() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "sleep 5 & wait"]);
        let started = Instant::now();
        let error = collect_window(command, Duration::from_millis(150)).unwrap_err();
        assert!(error.contains("超时"), "{error}");
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "超时没有硬上界，用了 {:?}",
            started.elapsed()
        );
    }

    fn file_with_lines(dir: &Path, name: &str, limit: u64) -> (PathBuf, String) {
        let path = dir.join(name);
        let line = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n";
        let mut content = String::new();
        while (content.len() as u64) + (line.len() as u64) <= limit {
            content.push_str(line);
        }
        fs::write(&path, &content).unwrap();
        (path, content)
    }

    #[test]
    fn file_just_over_cap_is_read_whole_without_marker() {
        let dir = temp_dir("just-over-cap");
        let (path, content) = file_with_lines(&dir, "daemon.log", CAP_BYTES + LINE_SCAN_BYTES);
        assert!(content.len() as u64 > CAP_BYTES);
        let window = read_file_window(&path).unwrap();
        assert_eq!(window.bytes, content.len() as u64);
        assert!(!window.truncated, "只比 2 MiB 多一点的文件不该标截断");
        assert!(!window.text.contains("中间已截断"));
        assert_eq!(window.text, content);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn file_at_window_limit_is_read_whole() {
        let dir = temp_dir("window-limit");
        let (path, content) = file_with_lines(&dir, "daemon.log", whole_file_limit());
        let window = read_file_window(&path).unwrap();
        assert!(!window.truncated);
        assert!(!window.text.contains("中间已截断"));
        assert_eq!(window.text, content);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn file_over_window_limit_marks_real_dropped_bytes() {
        let dir = temp_dir("over-window-limit");
        let (path, _) = file_with_lines(&dir, "daemon.log", whole_file_limit() + 256 * 1024);
        let window = read_file_window(&path).unwrap();
        assert!(window.truncated);
        assert!(window.text.contains("中间已截断"));
        assert!(!window.text.contains("截断 0 KiB"), "不能写「截断 0 KiB」");
        assert!(window.text.len() < (whole_file_limit() + 4096) as usize);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn stream_just_over_cap_is_complete() {
        let mut state = StreamState::default();
        let line = b"line-0123456789abcdef0123456789abcdef0123456789abcdef01234567\n";
        while (state.total as usize) <= CAP_BYTES as usize {
            state.push(line);
        }
        let window = state.into_window();
        assert!(!window.truncated, "环形队列没丢字节，不该标截断");
        assert!(!window.text.contains("中间已截断"));
        assert_eq!(window.text.len() as u64, window.bytes);
    }

    #[test]
    fn stream_ring_overflow_reports_real_dropped_bytes() {
        let mut state = StreamState::default();
        let chunk = vec![b'x'; 64 * 1024];
        let target = (CAP_BYTES + LINE_SCAN_BYTES * 4) as usize;
        while (state.total as usize) < target {
            state.push(&chunk);
        }
        let window = state.into_window();
        assert!(window.truncated);
        assert!(window.text.contains("中间已截断"));
        assert!(!window.text.contains("截断 0 KiB"), "不能写「截断 0 KiB」");
    }
}
