//! 桌面端 / 接入器日志按大小滚动（与 Android 45535 的 `ServiceLogRotation.trim` 同一序列）。
//!
//! 写入方（launchd 重定向、host 给 daemon 的继承句柄、安装 hook）都持有 O_APPEND 句柄：
//! - 不能 rename：fd 跟着旧 inode 走，新建的同名文件会一直是空的；
//! - 不能截断到 0：会丢证据；
//! - 所以从偏移 0 覆盖写「marker + 最近一段」，把轮转期间新追加的行补到末尾，最后才 set_len。
//!   文件全程不为空；中途被杀/断电，下一轮检查重做。
//!
//! 高水位 20 MiB、低水位 10 MiB：只在 size > 20 MiB 时执行，保留最近 10 MiB（含 marker 本身）。
//! 参数按桌面端的写入量定：最吵的 desktop out 约 7.2 MiB/天，10 MiB 低水位约保留 1.4 天，
//! 且始终覆盖诊断导出读取的 2 MiB 窗口。

use std::fs::{self, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;

/// 单文件高水位：超过才裁剪。
pub const LIMIT_BYTES: u64 = 20 * 1024 * 1024;
/// 裁剪后保留的最近字节数（含 marker）。
pub const KEEP_BYTES: u64 = 10 * 1024 * 1024;
/// 补读轮转期间新追加行的最大轮数，避免写入方持续高速追加时死循环。
const MAX_DELTA_ROUNDS: usize = 64;
const MIB: u64 = 1024 * 1024;

/// 扫描 `dir` 下所有 `*.log` 普通文件并裁剪；单文件失败只记一条告警，不中断其他文件。
///
/// 目录不存在视为没有日志（Linux 走 journald），返回空告警。
pub fn trim_logs(dir: &Path) -> Vec<String> {
    trim_dir_with(dir, |path| trim_file(path, LIMIT_BYTES, KEEP_BYTES))
}

fn trim_dir_with<F>(dir: &Path, mut trim: F) -> Vec<String>
where
    F: FnMut(&Path) -> io::Result<()>,
{
    let mut warnings = Vec::new();
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return warnings,
        Err(error) => {
            warnings.push(format!("日志目录读取失败 {}: {error}", dir.display()));
            return warnings;
        }
    };
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                warnings.push(format!("日志目录项读取失败 {}: {error}", dir.display()));
                continue;
            }
        };
        let path = entry.path();
        if !path
            .file_name()
            .map(|name| name.to_string_lossy().ends_with(".log"))
            .unwrap_or(false)
        {
            continue;
        }
        // symlink_metadata：只看文件本身，不跟随符号链接（macOS 的 tick 是 root，
        // 日志目录属于安装用户，避免 root 被链接指向任意文件）。
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) => {
                warnings.push(format!("日志文件信息读取失败 {}: {error}", path.display()));
                continue;
            }
        };
        if !metadata.file_type().is_file() {
            continue;
        }
        if let Err(error) = trim(&path) {
            warnings.push(format!("日志裁剪失败 {}: {error}", path.display()));
        }
    }
    warnings
}

/// 单个文件的滚动；失败由调用方记录，下一轮检查会重做。
pub fn trim_file(path: &Path, limit: u64, keep: u64) -> io::Result<()> {
    trim_file_inner(path, limit, keep, || {})
}

fn trim_file_inner(
    path: &Path,
    limit: u64,
    keep: u64,
    after_overwrite: impl FnOnce(),
) -> io::Result<()> {
    let length = fs::metadata(path)?.len();
    if length <= limit {
        return Ok(());
    }
    let marker = marker_line(limit, length)?;
    if marker.len() as u64 >= keep {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "log marker does not fit in keep budget",
        ));
    }
    let window = keep - marker.len() as u64;
    let mut file = OpenOptions::new().read(true).write(true).open(path)?;
    // 读末尾窗口；跳过第一行残片（按换行对齐）。整段没有换行时保留全部，避免丢内容。
    let start = length.saturating_sub(window);
    let mut tail = vec![0u8; (length - start) as usize];
    file.seek(SeekFrom::Start(start))?;
    file.read_exact(&mut tail)?;
    let offset = tail
        .iter()
        .position(|byte| *byte == b'\n')
        .map_or(0, |index| index + 1);
    // 从偏移 0 覆盖写；此时文件长度仍是原长，不为空。
    file.seek(SeekFrom::Start(0))?;
    file.write_all(&marker)?;
    file.write_all(&tail[offset..])?;
    let mut written = (marker.len() + tail.len() - offset) as u64;
    after_overwrite();
    // 把覆盖写期间新追加的行补到 written 之后；最多 64 轮。
    let mut end = length;
    for _ in 0..MAX_DELTA_ROUNDS {
        let current = file.metadata()?.len();
        if current <= end {
            break;
        }
        let delta_length = (current - end) as usize;
        let mut delta = vec![0u8; delta_length];
        file.seek(SeekFrom::Start(end))?;
        file.read_exact(&mut delta)?;
        file.seek(SeekFrom::Start(written))?;
        file.write_all(&delta)?;
        written += delta_length as u64;
        end = current;
    }
    file.set_len(written)
}

/// 一行合法 JSON 的 marker；文本日志和 JSON 日志都同一种写法。
fn marker_line(limit: u64, original: u64) -> io::Result<Vec<u8>> {
    #[derive(serde::Serialize)]
    struct Marker<'a> {
        level: &'a str,
        component: &'a str,
        timestamp: &'a str,
        message: &'a str,
    }
    let timestamp = local_timestamp();
    let message = format!(
        "日志超过 {}，已移除较早内容（原 {}）",
        limit_label(limit),
        original_label(original)
    );
    let mut bytes = serde_json::to_vec(&Marker {
        level: "warn",
        component: "log-rotation",
        timestamp: &timestamp,
        message: &message,
    })
    .map_err(io::Error::other)?;
    bytes.push(b'\n');
    Ok(bytes)
}

/// 上限标签：整 MiB 不带小数（与 45535 的 `limitLabel` 一致）。
fn limit_label(limit: u64) -> String {
    if limit % MIB == 0 {
        format!("{} MiB", limit / MIB)
    } else {
        format!("{:.1} MiB", limit as f64 / MIB as f64)
    }
}

/// 原大小：固定一位小数（与 45535 的 marker 一致）。
fn original_label(original: u64) -> String {
    format!("{:.1} MiB", original as f64 / MIB as f64)
}

/// 产品日志统一的本地时间格式 `YYYY-MM-DD HH:MM:SS`；与 line-stamp / Windows host 日志一致。
#[cfg(unix)]
pub(crate) fn local_timestamp() -> String {
    let now = unsafe { libc::time(std::ptr::null_mut()) };
    let mut broken_down = std::mem::MaybeUninit::<libc::tm>::uninit();
    let result = unsafe { libc::localtime_r(&now, broken_down.as_mut_ptr()) };
    if result.is_null() {
        return "1970-01-01 00:00:00".to_owned();
    }
    let time = unsafe { broken_down.assume_init() };
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
        time.tm_year + 1900,
        time.tm_mon + 1,
        time.tm_mday,
        time.tm_hour,
        time.tm_min,
        time.tm_sec
    )
}

#[cfg(windows)]
pub(crate) fn local_timestamp() -> String {
    use windows_sys::Win32::Foundation::SYSTEMTIME;
    use windows_sys::Win32::System::SystemInformation::GetLocalTime;
    let mut time: SYSTEMTIME = unsafe { std::mem::zeroed() };
    unsafe { GetLocalTime(&mut time) };
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
        time.wYear, time.wMonth, time.wDay, time.wHour, time.wMinute, time.wSecond
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "beecodeai-log-rotation-{}-{tag}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 每行 `index + 空格 + payload`，payload 不含空格/换行，便于断言整行完整。
    fn write_lines(path: &Path, count: usize, payload: usize) {
        let mut text = String::with_capacity(count * (payload + 8));
        let filler = "x".repeat(payload);
        for index in 0..count {
            text.push_str(&format!("{index} {filler}\n"));
        }
        fs::write(path, text).unwrap();
    }

    fn read(path: &Path) -> String {
        fs::read_to_string(path).unwrap()
    }

    fn marker(text: &str) -> serde_json::Value {
        serde_json::from_str(text.lines().next().expect("marker line")).unwrap()
    }

    #[test]
    fn below_limit_is_untouched() {
        let dir = temp_dir("below");
        let path = dir.join("small.log");
        write_lines(&path, 10, 20);
        let before = fs::read(&path).unwrap();
        trim_file(&path, 2 * MIB, MIB).unwrap();
        assert_eq!(fs::read(&path).unwrap(), before);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn missing_and_empty_are_noops() {
        let dir = temp_dir("empty");
        assert!(trim_logs(&dir).is_empty());
        let path = dir.join("empty.log");
        fs::write(&path, "").unwrap();
        trim_file(&path, 2 * MIB, MIB).unwrap();
        assert_eq!(fs::metadata(&path).unwrap().len(), 0);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn trims_to_keep_window_with_marker_and_complete_lines() {
        let dir = temp_dir("window");
        let path = dir.join("desktop.log");
        write_lines(&path, 4000, 1000);
        let last_line = read(&path).lines().last().unwrap().to_owned();
        trim_file(&path, 2 * MIB, MIB).unwrap();
        let text = read(&path);
        assert!(fs::metadata(&path).unwrap().len() <= MIB);
        let marker = marker(&text);
        assert_eq!(marker["level"], "warn");
        assert_eq!(marker["component"], "log-rotation");
        let message = marker["message"].as_str().unwrap();
        assert!(message.contains("原 "), "{message}");
        assert!(message.ends_with(" MiB）"), "{message}");
        assert_eq!(marker["timestamp"].as_str().unwrap().len(), 19);
        let mut lines = text.lines();
        lines.next();
        let second = lines.next().unwrap();
        assert_eq!(
            second.split(' ').count(),
            2,
            "first retained line must be complete: {second}"
        );
        assert_eq!(text.lines().last().unwrap(), last_line);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn utf8_lines_stay_intact() {
        let dir = temp_dir("utf8");
        let path = dir.join("cn.log");
        let filler = "字".repeat(400);
        let mut text = String::new();
        for index in 0..3000 {
            text.push_str(&format!("{index} 中文日志 {filler}\n"));
        }
        fs::write(&path, text).unwrap();
        trim_file(&path, 2 * MIB, MIB).unwrap();
        let trimmed = read(&path);
        assert!(!trimmed.contains('\u{FFFD}'), "utf8 must not be split");
        assert!(marker(&trimmed)["message"]
            .as_str()
            .unwrap()
            .contains("原 "));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn appends_during_trim_are_carried_over_and_file_is_never_empty() {
        let dir = temp_dir("delta");
        let path = dir.join("daemon.log");
        write_lines(&path, 4000, 1000);
        let mut writer = OpenOptions::new().append(true).open(&path).unwrap();
        trim_file_inner(&path, 2 * MIB, MIB, || {
            // 覆盖写之后、补 delta 之前：文件必须不为空，且新追加的行要被补到末尾。
            assert!(fs::metadata(&path).unwrap().len() > 0);
            writer.write_all(b"during-1 x\n").unwrap();
            writer.write_all(b"during-2 x\n").unwrap();
            writer.flush().unwrap();
        })
        .unwrap();
        // 裁剪后同一个 O_APPEND 句柄继续写（模拟 launchd / 继承句柄）。
        writer.write_all(b"after x\n").unwrap();
        writer.flush().unwrap();
        let text = read(&path);
        assert!(!text.is_empty());
        assert!(!text.contains('\0'), "no sparse hole");
        assert!(text.contains("during-1 x"));
        assert!(text.contains("during-2 x"));
        assert!(text.trim_end().ends_with("after x"));
        assert_eq!(marker(&text)["component"], "log-rotation");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn file_failure_is_isolated_and_retried() {
        let dir = temp_dir("isolate");
        let good = dir.join("good.log");
        let bad = dir.join("bad.log");
        write_lines(&good, 4000, 1000);
        write_lines(&bad, 4000, 1000);
        let bad_before = fs::read(&bad).unwrap();
        let attempts = AtomicUsize::new(0);
        let mut trim = |path: &Path| -> io::Result<()> {
            if path.file_name().unwrap() == "bad.log" {
                attempts.fetch_add(1, Ordering::SeqCst);
                return Err(io::Error::other("boom"));
            }
            trim_file(path, 2 * MIB, MIB)
        };
        let warnings = trim_dir_with(&dir, &mut trim);
        assert!(warnings.iter().any(|warning| warning.contains("bad.log")));
        assert!(fs::metadata(&good).unwrap().len() <= MIB);
        assert_eq!(fs::read(&bad).unwrap(), bad_before);
        let warnings = trim_dir_with(&dir, &mut trim);
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        assert!(warnings.iter().any(|warning| warning.contains("bad.log")));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn read_only_file_is_not_touched() {
        use std::os::unix::fs::PermissionsExt;
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let dir = temp_dir("readonly");
        let path = dir.join("locked.log");
        write_lines(&path, 4000, 1000);
        let before = fs::read(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o444)).unwrap();
        assert!(trim_file(&path, 2 * MIB, MIB).is_err());
        assert_eq!(fs::read(&path).unwrap(), before);
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn locked_file_is_not_touched() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = temp_dir("locked");
        let path = dir.join("locked.log");
        write_lines(&path, 4000, 1000);
        let before = fs::read(&path).unwrap();
        // 独占打开（不共享），模拟被别的进程锁住。
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&path)
            .unwrap();
        assert!(trim_file(&path, 2 * MIB, MIB).is_err());
        drop(lock);
        assert_eq!(fs::read(&path).unwrap(), before);
        assert!(trim_file(&path, 2 * MIB, MIB).is_ok());
        assert!(fs::metadata(&path).unwrap().len() <= MIB);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn symlink_and_non_log_are_skipped() {
        use std::os::unix::fs::symlink;
        let dir = temp_dir("symlink");
        let target = dir.join("target.txt");
        write_lines(&target, 4000, 1000);
        let before = fs::read(&target).unwrap();
        symlink(&target, dir.join("link.log")).unwrap();
        fs::create_dir(dir.join("folder.log")).unwrap();
        let warnings = trim_logs(&dir);
        assert!(warnings.is_empty(), "{warnings:?}");
        assert_eq!(fs::read(&target).unwrap(), before);
        fs::remove_dir_all(&dir).unwrap();
    }
}
