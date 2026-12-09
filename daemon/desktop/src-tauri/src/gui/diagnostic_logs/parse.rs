//! 时间戳与 ANSI 解析、字节格式化、导出拼装。
//!
//! 来源：拆分前的 `gui/diagnostic_logs.rs` 第 440–546、873–957 行，逐行搬移，未改行为。

use chrono::{DateTime, Local, NaiveDateTime, SecondsFormat, TimeZone, Utc};

use super::*;

pub(crate) fn to_utc(value: DateTime<Utc>) -> String {
    value.to_rfc3339_opts(SecondsFormat::Millis, true)
}


pub(crate) fn parse_candidate(value: &str) -> Option<String> {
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


pub(crate) fn parse_line_time(line: &str) -> Option<String> {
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


pub(crate) fn first_line_time(text: &str) -> Option<String> {
    text.lines().next().and_then(parse_line_time)
}


pub(crate) fn last_line_time(text: &str) -> Option<String> {
    text.lines().last().and_then(parse_line_time)
}


/// 去掉终端的 ANSI 颜色 / 控制序列；Docker 里的 Meilisearch 日志自带这些码。
pub(crate) fn strip_ansi(text: &str) -> String {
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


pub(crate) fn os_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "macOS"
    } else if cfg!(windows) {
        "Windows"
    } else {
        "Linux"
    }
}


pub(crate) fn trim_zero(value: f64) -> String {
    let text = format!("{value:.1}");
    match text.strip_suffix(".0") {
        Some(value) => value.to_owned(),
        None => text,
    }
}


pub(crate) fn format_bytes(bytes: u64) -> String {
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


pub(crate) fn build_export(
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
