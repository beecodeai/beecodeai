//! 诊断日志的单元测试。
//!
//! 来源：拆分前的 `gui/diagnostic_logs.rs` 第 1019–1441 行，逐行搬移，未改行为。

// ─── 单测 ────────────────────────────────────────────────────────────────

use std::fs;
use std::path::{Path, PathBuf};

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
