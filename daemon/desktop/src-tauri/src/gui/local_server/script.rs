//! 安装脚本的解析与获取（打包内置 / 已下载 / 远端）。
//!
//! 来源：拆分前的 `gui/local_server.rs` 第 574–658 行，逐行搬移，未改行为。

use std::path::{Path, PathBuf};

use serde::Serialize;

use super::*;

/// 安装中给前端的日志行。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LogLine {
    line: String,
}


pub(crate) fn emit_line(app: &tauri::AppHandle, line: &str) {
    let _ = app.emit(
        LOG_EVENT,
        LogLine {
            line: line.to_owned(),
        },
    );
}


/// 安装脚本首行：站点现在的脚本是 `#!/usr/bin/env bash`，旧版是 `#!/bin/sh`。
/// 两种都放行，并且正文必须带 BeeCodeAI 标记——避免把错误页或跳转页当脚本执行。
pub(crate) fn is_install_script(script: &str) -> bool {
    let first_line = script.lines().next().unwrap_or("").trim_end();
    matches!(first_line, "#!/bin/sh" | "#!/usr/bin/env bash") && script.contains("BeeCodeAI")
}


pub(crate) fn download_install_script() -> Result<String, String> {
    let response = ureq::get(INSTALL_URL)
        .timeout(Duration::from_secs(60))
        .call()
        .map_err(|error| format!("下载安装脚本失败：{error}"))?;
    let script = response
        .into_string()
        .map_err(|error| format!("读取安装脚本失败：{error}"))?;
    if !is_install_script(&script) {
        return Err("下载到的安装脚本内容不对，请稍后重试".to_owned());
    }
    Ok(script)
}


/// 非 prod 桌面包内的安装脚本路径。
///
/// Windows/Linux 在可执行文件同目录；macOS 在 App bundle 的 `Contents/Resources`。
/// 文件名固定 `install-server.sh`，与构建脚本复制时使用的名字一致。
pub(crate) fn sidecar_path_for(exe: &Path, macos_bundle: bool) -> Option<PathBuf> {
    let dir = exe.parent()?;
    if macos_bundle {
        return Some(dir.parent()?.join("Resources").join(INSTALL_SCRIPT_FILE));
    }
    Some(dir.join(INSTALL_SCRIPT_FILE))
}


pub(crate) fn packaged_install_script() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    let path = sidecar_path_for(&exe, cfg!(target_os = "macos"))?;
    std::fs::read_to_string(path).ok()
}


/// 选择安装脚本：prod 用站点最新脚本；非 prod 用随包 sidecar。
///
/// 抽成纯函数是为了覆盖「非 prod 缺脚本时不联网、不回退正式站点」的分支。
pub(crate) fn resolve_install_script(
    deployment: &str,
    packaged: Option<String>,
    download_site: impl FnOnce() -> Result<String, String>,
) -> Result<String, String> {
    if deployment == "prod" {
        return download_site();
    }
    let script = packaged.ok_or_else(|| {
        format!("当前桌面构建没有携带安装脚本（缺少 {INSTALL_SCRIPT_FILE}），无法安装服务器")
    })?;
    if !is_install_script(&script) {
        return Err(format!(
            "安装脚本内容不对（{INSTALL_SCRIPT_FILE}），请重新安装桌面端"
        ));
    }
    Ok(script)
}


pub(crate) fn install_script() -> Result<String, String> {
    resolve_install_script(
        &deployment(),
        packaged_install_script(),
        download_install_script,
    )
}
