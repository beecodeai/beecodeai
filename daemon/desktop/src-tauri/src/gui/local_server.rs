//! 本机服务端：环境检测、一键安装、读取访问地址与登录码。
//!
//! Windows 没有原生 Docker 路径：安装脚本在 WSL2 的默认发行版里跑；macOS 直接跑。
//! 检测口径与安装脚本保持一致（Docker + Compose；当前用户没权限但 sudo 可用也算可用）。
//!
//! 来源：拆分前的 `gui/local_server.rs` 第 1–126、569–573、1057–1087 行（模块声明与重导出为新增）。

use std::collections::BTreeMap;
#[cfg(windows)]
use std::io::Write;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::Emitter;

#[cfg(windows)]
use crate::platform::hidden_command;


mod compose;
mod detect;
mod install;
mod script;
mod status;
#[cfg(test)]
mod tests;


/// prod 桌面从正式站点下载最新安装脚本（与用户手敲的安装命令同一条）。
///
/// 指向的是本仓库 `deploy/installer/install-quick.sh` 的发布形态：发版后线上这份就是它的渲染结果，
/// 仓库是唯一真源；线上落后只说明新版本还没发版，不代表有两份脚本。
///
/// 非 prod 桌面不访问这个地址：构建期把本次 `build/install-quick.sh` 复制成包内 sidecar
/// `install-server.sh`，安装脚本里的 buildId、镜像 tag、上报 origin 都与桌面构建一致。
const INSTALL_URL: &str = "https://code.ezboti.com/install.sh";

/// 非 prod 桌面包随包携带的安装脚本文件名（Windows/Linux 在可执行文件同目录，macOS 在 Contents/Resources）。
const INSTALL_SCRIPT_FILE: &str = "install-server.sh";

/// 配置里读不到端口时的回落值（容器内部仍是 9630）。
const PORT: u16 = 9630;

/// 新装自动选端口时最多向后找多少个（9630–9729）。
#[cfg_attr(not(windows), allow(dead_code))]
const PORT_SCAN_LIMIT: u16 = 100;

const LOG_EVENT: &str = "local-server-log";

/// 缺 WSL2（没装 / 默认发行版是 WSL1）时的用户可见提示。
///
/// 这是本页唯一的「装不了」出口：只有 `wsl.available == false` 时才非空，前端据此把
/// 「安装并启动」换成「查看安装指引」。
const WSL2_MISSING_GUIDANCE: &str = "这台电脑还没有 WSL2，需要先完成系统设置，才能安装服务。";


static INSTALLING: AtomicBool = AtomicBool::new(false);


#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerStatus {
    pub found: bool,
    pub running: bool,
    pub compose: bool,
    pub detail: String,
}


#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WslStatus {
    pub available: bool,
    pub distro: String,
    /// 默认发行版当前是 Stopped：这次探测没有进 WSL，安装/运行状态都读不到。
    pub stopped: bool,
}


#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalServerStatus {
    pub guidance: String,
    pub wsl: Option<WslStatus>,
    pub docker: DockerStatus,
    pub installed: bool,
    pub running: bool,
    pub initialized: Option<bool>,
    pub server_build_id: Option<String>,
    /// 本机服务端 health 里的搜索状态；旧服务端没有时为 None。
    pub search_state: Option<String>,
    pub public_url: Option<String>,
    /// 只有本机能访问（Windows 的 WSL NAT 没暴露到局域网）。
    pub local_only: bool,
    pub bootstrap_code: Option<String>,
    pub deployment: String,
    pub error: Option<String>,
}


impl LocalServerStatus {
    fn empty() -> Self {
        Self {
            guidance: String::new(),
            wsl: None,
            docker: DockerStatus {
                found: false,
                running: false,
                compose: false,
                detail: String::new(),
            },
            installed: false,
            running: false,
            initialized: None,
            server_build_id: None,
            search_state: None,
            public_url: None,
            local_only: false,
            bootstrap_code: None,
            deployment: deployment(),
            error: None,
        }
    }
}


/// 本构建的部署代号。prod 构建仍是 prod；非 prod 构建装到自己的部署目录。
fn deployment() -> String {
    crate::desktop::paths::deployment_or_prod()
}


fn deploy_dir_for(deployment: &str) -> String {
    format!("~/deploy/beecodeai-{deployment}")
}


/// 安装器唯一的配置位置：`deploy/installer/install-quick.sh` 只写这里。
fn deploy_env_path_for(deployment: &str) -> String {
    format!("{}/config/deploy.env", deploy_dir_for(deployment))
}


fn deploy_env_path() -> String {
    deploy_env_path_for(&deployment())
}


#[tauri::command(async)]
pub fn local_server_status() -> Result<LocalServerStatus, String> {
    Ok(read_status(detect()))
}


/// 命令错误：把「本次操作的业务结果」用稳定 code 传给前端，不靠中文或刷新后的状态推断。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandError {
    pub code: String,
    pub message: String,
}


impl CommandError {
    fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_owned(),
            message: message.into(),
        }
    }
}


impl From<String> for CommandError {
    fn from(message: String) -> Self {
        Self::new("internal_error", message)
    }
}


/// 安装器用这个退出码表示「环境不支持托管 Docker」（普通失败是 1）。
pub const EXIT_ENV_UNSUPPORTED: i32 = 4;

/// 「环境不支持托管 Docker」的稳定错误 token（前端按它渲染指引，不匹配中文）。
pub const ENV_UNSUPPORTED_TOKEN: &str = "env_unsupported";

/// 与安装器同一句用户文案（不含 systemd / PID 1 这类术语）。
pub const ENV_UNSUPPORTED_TEXT: &str =
    "这台电脑的 WSL 不能自动安装或启动 Docker，无法继续安装或启动服务。请改用标准 Ubuntu 的 WSL2 环境后重试；需要帮助可以查看安装指引。";


// 子模块拆出后，其他 gui 模块与兄弟子模块仍按 local_server::<名字> 引用：
// 在根上重导出，模块路径与调用点都不变。
pub(crate) use detect::{wsl1_status, wsl_stopped_status};
pub(crate) use detect::detect;
#[cfg(windows)]
pub(crate) use detect::{command_label, run_output, wsl, wsl_default, wsl_stopped};
#[cfg(windows)]
pub(crate) use detect::windows_lan_ip;
pub(crate) use status::{
    deploy_port, deploy_port_from, env_present, first_value, health, parse_env, read_env_text,
    read_status,
};
#[cfg(not(windows))]
pub(crate) use status::{read_env_text_at, read_env_text_at_for};
pub(crate) use script::{emit_line, install_script, is_install_script, resolve_install_script, sidecar_path_for};
pub(crate) use install::{local_server_install, DETAIL_TAIL_LINES, WINDOWS_INSTALL_WRAPPER, install_args_for, install_args_for_port, output_with_timeout, parse_listening_port, pick_free_port, tail_text, windows_install_args};
#[cfg(windows)]
pub(crate) use install::{WSL_SS_TIMEOUT, detect_free_port, wsl_default_user, wsl_listening_ports};
pub(crate) use compose::{
    local_server_start, local_server_stop, compose_script, compose_script_for,
};
#[cfg(windows)]
pub(crate) use compose::{DockerReady, ensure_docker_running, wsl_systemd_missing};

// Tauri 的 generate_handler! 按 local_server::<命令> 解析，需要同时取到命令函数与它旁边
// 的 __cmd__* / __tauri_command_name_* 宏：拆到子模块后一并重导出，模块路径保持不变。
pub(crate) use compose::{
    __cmd__local_server_start, __cmd__local_server_stop,
    __tauri_command_name_local_server_start, __tauri_command_name_local_server_stop,
};
pub(crate) use install::{__cmd__local_server_install, __tauri_command_name_local_server_install};
