//! 下载超时：慢速续传、空闲超时、旧超时回归。
//!
//! 来源：拆分前的 `src/tests.rs` 第 1225–1339 行，逐行搬移，未改断言。

use std::time::Duration;

use super::unique_dir;
use crate::desktop::http::Transport;

#[test]
fn ureq_download_trickles_past_the_idle_timeout_but_still_completes() {
    // 每 50ms 吐 1 字节、总共 10 字节 ≈ 500ms：总时长超过 idle(200ms)，但没有一次停顿超过 idle，
    // 所以下载必须成功——慢速公网靠的就是这个语义（不设整体超时）。
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = std::thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let mut buffer = [0_u8; 1024];
            let _ = std::io::Read::read(&mut stream, &mut buffer);
            let header = b"HTTP/1.1 200 OK\r\ncontent-length: 10\r\nconnection: close\r\n\r\n";
            let _ = std::io::Write::write_all(&mut stream, header);
            for _ in 0..10 {
                if std::io::Write::write_all(&mut stream, b"x").is_err() {
                    break;
                }
                let _ = std::io::Write::flush(&mut stream);
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    });
    let destination = unique_dir("download-trickle").join("payload.bin");
    let started = std::time::Instant::now();
    let result = crate::desktop::http::UreqTransport.download(
        &format!("http://127.0.0.1:{port}/dl/build/beecodeai-linux-x64"),
        &destination,
        Duration::from_millis(200),
    );
    let elapsed = started.elapsed();
    assert!(result.is_ok(), "trickle download must succeed: {result:?}");
    assert!(
        elapsed > Duration::from_millis(300),
        "download must exceed the idle timeout in total: {elapsed:?}"
    );
    assert_eq!(std::fs::read(&destination).unwrap(), b"xxxxxxxxxx");
    let _ = server.join();
}


#[test]
fn ureq_download_fails_after_the_idle_timeout_without_data() {
    // 响应头之后 600ms 没有数据：连续无数据超过 idle(200ms) 必须失败（真正的卡死）。
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = std::thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let mut buffer = [0_u8; 1024];
            let _ = std::io::Read::read(&mut stream, &mut buffer);
            let header = b"HTTP/1.1 200 OK\r\ncontent-length: 10\r\nconnection: close\r\n\r\n";
            let _ = std::io::Write::write_all(&mut stream, header);
            let _ = std::io::Write::flush(&mut stream);
            std::thread::sleep(Duration::from_millis(600));
        }
    });
    let destination = unique_dir("download-stall").join("payload.bin");
    let started = std::time::Instant::now();
    let result = crate::desktop::http::UreqTransport.download(
        &format!("http://127.0.0.1:{port}/dl/build/beecodeai-linux-x64"),
        &destination,
        Duration::from_millis(200),
    );
    let elapsed = started.elapsed();
    assert!(result.is_err(), "stalled download must fail");
    assert!(elapsed < Duration::from_secs(2), "elapsed {elapsed:?}");
    let _ = server.join();
}


#[test]
fn ureq_download_stall_shorter_than_idle_succeeds_but_old_short_timeout_would_fail() {
    // 响应头之后停顿 1.2 秒才发数据：idle=2s 能等到（新语义，300s 同理），
    // idle=300ms（模拟旧的 60/30 秒短超时）会在停顿期间失败。
    fn start_stalling_server() -> (u16, std::thread::JoinHandle<()>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buffer = [0_u8; 1024];
                let _ = std::io::Read::read(&mut stream, &mut buffer);
                let header = b"HTTP/1.1 200 OK\r\ncontent-length: 4\r\nconnection: close\r\n\r\n";
                let _ = std::io::Write::write_all(&mut stream, header);
                let _ = std::io::Write::flush(&mut stream);
                std::thread::sleep(Duration::from_millis(1_200));
                let _ = std::io::Write::write_all(&mut stream, b"data");
                let _ = std::io::Write::flush(&mut stream);
            }
        });
        (port, handle)
    }

    let (port, server) = start_stalling_server();
    let destination = unique_dir("download-stall-tolerant").join("payload.bin");
    let tolerated = crate::desktop::http::UreqTransport.download(
        &format!("http://127.0.0.1:{port}/dl/build/beecodeai-linux-x64"),
        &destination,
        Duration::from_millis(2_000),
    );
    assert!(
        tolerated.is_ok(),
        "1.2s stall must not fail a 2s idle timeout: {tolerated:?}"
    );
    assert_eq!(std::fs::read(&destination).unwrap(), b"data");
    let _ = server.join();

    let (port, server) = start_stalling_server();
    let destination = unique_dir("download-stall-short").join("payload.bin");
    let failed = crate::desktop::http::UreqTransport.download(
        &format!("http://127.0.0.1:{port}/dl/build/beecodeai-linux-x64"),
        &destination,
        Duration::from_millis(300),
    );
    assert!(
        failed.is_err(),
        "the old short timeout would fail on the same 1.2s stall"
    );
    let _ = server.join();
}
