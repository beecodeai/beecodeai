//! 截断窗口与子进程采集：头+尾窗口、行边界、进程树回收、流式状态。
//!
//! 来源：拆分前的 `gui/diagnostic_logs.rs` 第 185–439 行，逐行搬移，未改行为。

use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::process::{Child, Command};
use std::thread;
use std::time::{Duration, Instant};

use super::*;

/// 头部窗口按行边界结束：最多再多读 64 KiB 找换行。
pub(crate) fn head_end(bytes: &[u8], head: usize) -> usize {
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
pub(crate) fn tail_start(bytes: &[u8], start: usize) -> usize {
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


pub(crate) fn truncation_marker(dropped: u64) -> String {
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
pub(crate) fn whole_file_limit() -> u64 {
    CAP_BYTES + LINE_SCAN_BYTES * 2
}


pub(crate) fn read_file_window(path: &Path) -> std::io::Result<Window> {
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
pub(crate) fn kill_tree(child: &mut Child) {
    #[cfg(unix)]
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    let _ = child.kill();
    let _ = child.wait();
}


/// 把一次子进程输出按「头 + 尾」窗口收集，不把整份日志读进内存。
pub(crate) fn collect_window(mut command: Command, timeout: Duration) -> Result<Window, String> {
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
pub(crate) struct StreamState {
    pub(crate) head: Vec<u8>,
    pub(crate) tail: VecDeque<u8>,
    pub(crate) total: u64,
    stderr: Vec<u8>,
}


impl StreamState {
    pub(crate) fn push(&mut self, chunk: &[u8]) {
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

    pub(crate) fn into_window(self) -> Window {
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
