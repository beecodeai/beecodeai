//! Linux 服务定义合并、原子写、自愈与 root tick 的用例（12 个）。
//!
//! 来源：拆分前的 `src/tests.rs` 第 645–889 区间 行，逐行搬移，未改断言。

use std::path::Path;
use std::time::Duration;
use crate::desktop::connection::{resolve_desktop_paths, ResolvedConnection};
use crate::desktop::heal::{heal_user_config, resolve_account};
use crate::desktop::tick::run_root_tick_with_timeout;

use super::linux_support::{account, connection, token};

use crate::desktop::service::*;

#[test]
fn merge_preserves_explicit_port_and_no_port_is_unchanged() {
    let generated = "[Service]\nEnvironment=BEECODEAI_ENV=shadowtest\nExecStart=x\n";
    let existing = "[Service]\nEnvironment=BEECODEAI_ENV=shadowtest\nEnvironment=BEECODEAI_PORT=9701\nExecStart=x\n";
    let merged = merge_systemd_port_override(existing, generated);
    assert!(merged.contains("Environment=BEECODEAI_PORT=9701"));
    assert_eq!(
        merge_systemd_port_override("[Service]\n", generated),
        generated
    );
}


#[test]
fn merge_replaces_generated_port_with_installed_port() {
    let generated = "[Service]\nEnvironment=BEECODEAI_ENV=x\nEnvironment=BEECODEAI_PORT=1\n";
    let existing = "[Service]\nEnvironment=BEECODEAI_PORT=9701\n";
    let merged = merge_systemd_port_override(existing, generated);
    assert!(merged.contains("Environment=BEECODEAI_PORT=9701"));
    assert!(!merged.contains("Environment=BEECODEAI_PORT=1"));
}


#[test]
fn service_definition_backup_then_noop_then_override() {
    let dir = super::unique_dir("service-merge");
    let service = dir.join("beecodeai-daemon-shadowtest.service");
    let service_path = service.to_str().unwrap();
    let generated =
        "[Service]\nEnvironment=BEECODEAI_ENV=shadowtest\nExecStart=/root/.beecodeai-shadowtest/bin/beecodeai\nKillMode=mixed\n";
    assert!(write_service_definition_if_changed(service_path, generated).unwrap());
    // 同内容 no-op
    assert!(!write_service_definition_if_changed(service_path, generated).unwrap());
    // 已装定义带显式端口：合并保留端口并写 .bak
    let with_port = "[Service]\nEnvironment=BEECODEAI_ENV=shadowtest\nEnvironment=BEECODEAI_PORT=9701\nExecStart=/root/.beecodeai-shadowtest/bin/beecodeai\n";
    std::fs::write(&service, with_port).unwrap();
    assert!(write_service_definition_if_changed(service_path, generated).unwrap());
    let merged = std::fs::read_to_string(&service).unwrap();
    assert!(merged.contains("Environment=BEECODEAI_PORT=9701"));
    assert!(Path::new(&service_definition_backup_path(service_path)).exists());
    let _ = std::fs::remove_dir_all(&dir);
}


#[test]
fn service_definition_read_error_does_not_overwrite_or_backup() {
    let dir = super::unique_dir("service-unreadable");
    let service = dir.join("beecodeai-daemon-shadowtest.service");
    // 非 UTF-8：read_to_string 失败必须抛出，不能被当成「没有现有定义」。
    std::fs::write(&service, [0xff, 0xfe, 0x00, 0x01]).unwrap();
    let before = std::fs::read(&service).unwrap();
    let error = write_service_definition_if_changed(service.to_str().unwrap(), "[Service]\n")
        .unwrap_err();
    assert_eq!(error.code, "OperationFailed");
    assert_eq!(std::fs::read(&service).unwrap(), before);
    assert!(!Path::new(&service_definition_backup_path(service.to_str().unwrap())).exists());
    let _ = std::fs::remove_dir_all(&dir);
}

// ── 原子写 ────────────────────────────────────────────────────


#[test]
fn atomic_write_creates_temp_0600_and_leaves_no_residue() {
    use std::os::unix::fs::PermissionsExt;
    let dir = super::unique_dir("fsops-atomic");
    std::fs::create_dir_all(&dir).unwrap();
    let (temporary, handle) = crate::desktop::fsops::create_temp_file(&dir).unwrap();
    assert_eq!(
        std::fs::metadata(&temporary).unwrap().permissions().mode() & 0o777,
        0o600,
        "temp file must be created 0600 before any content is written"
    );
    drop(handle);
    let _ = std::fs::remove_file(&temporary);

    let target = dir.join("daemon-config.json");
    crate::desktop::fsops::write_file_atomic(&target, b"{}\n", 0o600, None).unwrap();
    assert_eq!(
        std::fs::metadata(&target).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert!(!std::fs::read_dir(&dir)
        .unwrap()
        .filter_map(|entry| entry.ok())
        .any(|entry| entry.file_name().to_string_lossy().contains(".tmp")));
    let _ = std::fs::remove_dir_all(&dir);
}


#[test]
fn copy_file_atomic_failure_cleans_temp_file() {
    let dir = super::unique_dir("fsops-copy-fail");
    std::fs::create_dir_all(&dir).unwrap();
    let error = crate::desktop::fsops::copy_file_atomic(
        Path::new("/nonexistent-host-source"),
        &dir.join("beecodeai"),
        0o755,
        None,
    )
    .unwrap_err();
    assert_eq!(error.code, "OperationFailed");
    assert!(!std::fs::read_dir(&dir)
        .unwrap()
        .filter_map(|entry| entry.ok())
        .any(|entry| entry.file_name().to_string_lossy().contains(".tmp")));
    let _ = std::fs::remove_dir_all(&dir);
}

// ── 配置自愈 ──────────────────────────────────────────────────


#[test]
fn heal_rewrites_missing_user_config_from_root_copy() {
    let root_dir = super::unique_dir("heal-missing");
    let data_root = root_dir.join(".beecodeai-shadowtest");
    std::fs::create_dir_all(&data_root).unwrap();
    let paths = resolve_desktop_paths(&data_root).unwrap();
    let resolved = ResolvedConnection {
        connection: connection(),
        config_path: data_root.join("beecodeai-desktop-shadowtest.json"),
        source: "root",
    };
    let result = heal_user_config(&paths, &resolved, Some(&account())).unwrap();
    assert!(result.healed);
    let text = std::fs::read_to_string(&paths.user_config_path).unwrap();
    assert!(text.contains("\"computerId\":1"));
    assert!(text.contains("\"serverUrl\":\"http://127.0.0.1:9630\""));
    assert!(text.ends_with('\n'));
    let _ = std::fs::remove_dir_all(&root_dir);
}


#[test]
fn heal_skips_user_source_and_does_not_write() {
    let root_dir = super::unique_dir("heal-user-source");
    let data_root = root_dir.join(".beecodeai-shadowtest");
    std::fs::create_dir_all(&data_root).unwrap();
    let paths = resolve_desktop_paths(&data_root).unwrap();
    let resolved = ResolvedConnection {
        connection: connection(),
        config_path: paths.user_config_path.clone(),
        source: "user",
    };
    let result = heal_user_config(&paths, &resolved, Some(&account())).unwrap();
    assert!(!result.healed);
    assert!(!paths.user_config_path.exists());
    let _ = std::fs::remove_dir_all(&root_dir);
}


#[test]
fn heal_rejects_symlinked_data_root() {
    let root_dir = super::unique_dir("heal-symlink");
    let real = root_dir.join("real");
    std::fs::create_dir_all(&real).unwrap();
    let link = root_dir.join(".beecodeai-shadowtest");
    std::os::unix::fs::symlink(&real, &link).unwrap();
    let paths = resolve_desktop_paths(&link).unwrap();
    let resolved = ResolvedConnection {
        connection: connection(),
        config_path: link.join("beecodeai-desktop-shadowtest.json"),
        source: "root",
    };
    let error = heal_user_config(&paths, &resolved, Some(&account())).unwrap_err();
    assert_eq!(error.code, "ConfigHealFailed");
    let _ = std::fs::remove_dir_all(&root_dir);
}


#[test]
fn resolve_account_rejects_symlinked_data_root_with_valid_user_config() {
    let root_dir = super::unique_dir("account-symlink-valid");
    let real = root_dir.join("real");
    std::fs::create_dir_all(&real).unwrap();
    let link = root_dir.join(".beecodeai-shadowtest");
    std::os::unix::fs::symlink(&real, &link).unwrap();
    let paths = resolve_desktop_paths(&link).unwrap();
    // 有效 user config：heal_user_config 会短路成 valid，symlink 必须由 resolve_account 拒绝。
    std::fs::write(
        &paths.user_config_path,
        format!(
            "{{\"computerId\":1,\"serverUrl\":\"http://127.0.0.1:9630\",\"computerToken\":\"{}\"}}\n",
            token()
        ),
    )
    .unwrap();
    assert!(paths.user_config_path.exists());
    let error = resolve_account(&link).unwrap_err();
    assert!(
        error.message.contains("symlink"),
        "unexpected error: {}",
        error.message
    );
    let _ = std::fs::remove_dir_all(&root_dir);
}

// ── root-tick ─────────────────────────────────────────────────


#[test]
fn root_tick_times_out_and_kills_child() {
    let root_dir = super::unique_dir("root-tick-timeout");
    let data_root = root_dir.join(".beecodeai-shadowtest");
    let bin_dir = data_root.join("bin");
    std::fs::create_dir_all(&bin_dir).unwrap();
    let script = bin_dir.join("beecodeai");
    std::fs::write(&script, "#!/bin/sh\nsleep 30\n").unwrap();
    crate::desktop::fsops::set_mode(&script, 0o755).unwrap();
    let started = std::time::Instant::now();
    let error = run_root_tick_with_timeout(&data_root, Duration::from_millis(300)).unwrap_err();
    assert!(error.message.contains("timed out"));
    assert!(started.elapsed() < Duration::from_secs(5));
    let _ = std::fs::remove_dir_all(&root_dir);
}


#[test]
fn root_tick_spawn_failure_is_returned() {
    let root_dir = super::unique_dir("root-tick-missing");
    let data_root = root_dir.join(".beecodeai-shadowtest");
    std::fs::create_dir_all(&data_root).unwrap();
    let error = run_root_tick_with_timeout(&data_root, Duration::from_millis(200)).unwrap_err();
    assert!(error.message.contains("spawn"));
    let _ = std::fs::remove_dir_all(&root_dir);
}

// ── 升级引擎 ──────────────────────────────────────────────────
