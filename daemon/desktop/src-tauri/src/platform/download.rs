//! 桌面文件下载的纯逻辑（不依赖 tauri/gui）：先写同目录临时文件，成功后 rename。
//!
//! 放在非 gui 模块，便于 cargo test --no-default-features（test:rust:desktop）覆盖，
//! 不需要系统 GTK / WebView。

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::desktop::http::{Transport, UreqTransport};

/// 把不可信显示名安全化为单一路径组件；空/全非法时回退 download。
pub fn sanitize_filename(filename: &str) -> String {
    let cleaned: String = filename
        .chars()
        .map(|character| match character {
            '/' | '\\' | ':' => '_',
            value if (value as u32) <= 31 || (value as u32) == 127 => '_',
            value => value,
        })
        .collect();
    let trimmed = cleaned.trim_matches(|value: char| value == '.' || value.is_whitespace());
    if trimmed.is_empty() {
        "download".to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// 与目标同目录、带随机后缀的临时文件；避免覆盖用户目录里已有的同名 .part。
fn temp_path_for(target: &Path) -> PathBuf {
    let name = target
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("download");
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    target.with_file_name(format!(".{name}.{}.{nanos}.part", std::process::id()))
}

/// 下载 url 到 target：先写同目录临时文件，成功后 rename 覆盖。
///
/// 任何失败只删除临时文件，绝不触碰 target 的原内容（Windows 的
/// std::fs::rename 走 MoveFileExW(MOVEFILE_REPLACE_EXISTING)，本身可覆盖）。
pub fn download_to_path(url: &str, target: &Path, timeout: Duration) -> Result<(), String> {
    let temp = temp_path_for(target);
    let transport = UreqTransport;
    if let Err(error) = transport.download(url, &temp, timeout) {
        let _ = std::fs::remove_file(&temp);
        return Err(match error.status {
            Some(status) => format!("HTTP {status}: {}", error.message),
            None => error.message,
        });
    }
    if let Err(error) = std::fs::rename(&temp, target) {
        let _ = std::fs::remove_file(&temp);
        return Err(format!("写入 {} 失败：{error}", target.display()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;

    fn test_dir(name: &str) -> PathBuf {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("t5-download-tests")
            .join(format!("{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create test dir");
        dir
    }

    /// 起一个只回一次响应的本地 HTTP stub，返回 URL 与完成信号。
    fn serve_once(status: &str, body: &[u8]) -> (String, mpsc::Receiver<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind stub");
        let address = listener.local_addr().expect("stub addr");
        let (sender, receiver) = mpsc::channel();
        let status = status.to_owned();
        let body = body.to_vec();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut request = [0_u8; 1024];
                let _ = stream.read(&mut request);
                let head = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(head.as_bytes());
                let _ = stream.write_all(&body);
                let _ = stream.flush();
            }
            let _ = sender.send(());
        });
        (format!("http://{address}/file"), receiver)
    }

    fn part_files(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .expect("read dir")
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".part"))
            .collect()
    }

    #[test]
    fn sanitize_filename_strips_paths_and_fallbacks() {
        assert_eq!(sanitize_filename("a/b\\c:d.txt"), "a_b_c_d.txt");
        assert_eq!(sanitize_filename("  ..  "), "download");
        assert_eq!(sanitize_filename(""), "download");
    }

    #[test]
    fn downloads_body_to_new_target() {
        let dir = test_dir("new");
        let target = dir.join("out.bin");
        let (url, done) = serve_once("200 OK", b"hello-t5");
        download_to_path(&url, &target, Duration::from_secs(10)).expect("download");
        let _ = done.recv_timeout(Duration::from_secs(5));
        assert_eq!(std::fs::read(&target).unwrap(), b"hello-t5");
        assert!(part_files(&dir).is_empty(), "no .part left behind");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn http_error_keeps_existing_target_bytes() {
        let dir = test_dir("error");
        let target = dir.join("out.bin");
        std::fs::write(&target, b"original").unwrap();
        let (url, done) = serve_once("404 Not Found", b"");
        let result = download_to_path(&url, &target, Duration::from_secs(10));
        let _ = done.recv_timeout(Duration::from_secs(5));
        assert!(result.is_err(), "404 must be an error");
        assert_eq!(std::fs::read(&target).unwrap(), b"original");
        assert!(part_files(&dir).is_empty(), "no .part left behind");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn success_replaces_existing_target() {
        let dir = test_dir("replace");
        let target = dir.join("out.bin");
        std::fs::write(&target, b"old").unwrap();
        let (url, done) = serve_once("200 OK", b"new-body");
        download_to_path(&url, &target, Duration::from_secs(10)).expect("download");
        let _ = done.recv_timeout(Duration::from_secs(5));
        assert_eq!(std::fs::read(&target).unwrap(), b"new-body");
        assert!(part_files(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
