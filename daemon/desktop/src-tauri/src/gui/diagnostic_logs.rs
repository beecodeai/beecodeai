//! 诊断日志模块根：快照类型、窗口拼装与三个命令。
//!
//! 来源：拆分前的 `gui/diagnostic_logs.rs` 第 1–184、958–1018 行（模块声明与重导出为新增）。

use std::collections::VecDeque;

use std::fs;



use std::process::Command;

use std::sync::{Arc, Mutex};


use std::time::{Duration, Instant};



use serde::Serialize;


use super::local_server;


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
pub(crate) struct RawSegment {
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
pub(crate) struct Window {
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



mod collect;
mod parse;
mod sources;
#[cfg(test)]
mod tests;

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


// 拆到子模块后，兄弟子模块仍按 diagnostic_logs::<名字> 使用：在根上重导出，调用点不变。
pub(crate) use collect::*;
pub(crate) use parse::*;
pub(crate) use sources::*;
