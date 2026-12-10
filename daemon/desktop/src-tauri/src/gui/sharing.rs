//! 局域网共享模块根：状态模型、开关与提权入口。
//!
//! 来源：拆分前的 `gui/sharing.rs` 第 1–36、209–224、528–578、627–671、760–790、854–900、928–963 行（模块声明与重导出为新增）。

#[cfg(windows)]
use std::path::PathBuf;
use std::time::Duration;

use crate::lan_sharing::{
    // 这几个名字在拆分前就没有调用点（main 上同样产生 unused 警告）；保留原样，不在本次顺手清理。
    decide,
    enabled_from,
    in_sharing_range,
    is_relay_process,
    parse_netstat,
    parse_netstat_listeners,
    parse_port_choice,
    parse_portproxy,
    parse_rule_ports,
    parse_tasklist_services,
    port_choice_path,
    preferred_sharing_port,
    record_path,
    service_contains,
    sharing_candidates,
    sharing_range,
    Facts,
    PortListener,
    ProxyEntry,
    SharingState,
    PROXY_ADDRESS,
    PROXY_SERVICE,
    RELAY_ADDRESS,
};

mod firewall;
mod helper;
mod records;
#[cfg(test)]
mod tests;

const RULE_PREFIX: &str = "BeeCodeAI-";

const ELEVATED_TIMEOUT: Duration = Duration::from_secs(120);

pub use crate::platform::sharing::SharingStatus;

/// 本机服务端在 WSL 里的发布端口，取部署配置 `config/deploy.env` 的 `PORT`。
///
/// 共享监听端口必须与它不同：否则 iphlpsvc 的 0.0.0.0 会挡住 wslrelay 绑 127.0.0.1，
/// 服务端一重启就丢掉 Windows 侧入口。共享段（9530–9629）在服务端自动段（9630–9729）
/// 之下，正常部署不会撞上；显式把服务端设进共享段时才需要报错。
fn server_host_port() -> u16 {
    crate::gui::local_server::deploy_port()
}

fn deployment() -> String {
    crate::desktop::paths::deployment_or_prod()
}

fn rule_name(deployment: &str, port: u16) -> String {
    format!("{RULE_PREFIX}{deployment}-{port}")
}

pub fn status() -> SharingStatus {
    read_status()
}

/// 提权执行自身 sharing <verb>：提权进程没有可回传的 stdout，结果走 --result-file。
///
/// 提权由调用方发起：GUI 自己 runas；未提权的命令行入口在 cli.rs 自提权。
#[cfg(windows)]
fn elevate_sharing(extra: &[String]) -> Result<SharingStatus, String> {
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    let mut args = vec!["sharing".to_owned()];
    args.extend(extra.iter().cloned());
    let output =
        crate::platform::elevate::run_elevated(&exe, &args, None, ELEVATED_TIMEOUT, "共享设置")?;
    if output.exit_code != 0 {
        let message = output.stderr.trim();
        return Err(if message.is_empty() {
            format!("管理员操作失败（exit {}）", output.exit_code)
        } else {
            message.to_owned()
        });
    }
    Ok(read_status())
}

#[cfg(not(windows))]
fn elevate_sharing(_extra: &[String]) -> Result<SharingStatus, String> {
    Err("只有 Windows 需要端口共享".to_owned())
}

/// 开启共享：只建转发规则与放行，不等服务端、不重启服务端。
///
/// 端口由助手按本部署的共享段自动选（活动侧车 → 规则 → 选择文件 → 段内顺延）；
/// 规则指向服务端发布端口，服务端起没起来由服务端卡片表达，共享不依赖它。
pub fn enable() -> Result<SharingStatus, String> {
    elevate_sharing(&["enable".to_owned(), "--deployment".to_owned(), deployment()])
}

/// 关闭共享：助手按活动侧车和本部署规则名清端口，侧车丢了也能清干净。
pub fn disable() -> Result<SharingStatus, String> {
    elevate_sharing(&[
        "disable".to_owned(),
        "--deployment".to_owned(),
        deployment(),
    ])
}

pub fn start_iphlpsvc() -> Result<SharingStatus, String> {
    elevate_sharing(&["start-iphlpsvc".to_owned()])
}

/// 提权助手入口：执行一个 sharing 动作，结果写 --result-file，返回进程退出码。
///
/// 只在进程已提权时执行（GUI 的 runas 或 cli.rs 的自提权拉起）；未提权由调用方处理。
#[cfg(windows)]
pub fn run_helper(action: crate::cli::SharingAction, result_file: Option<PathBuf>) -> i32 {
    let deployment = deployment();
    let outcome = match action {
        crate::cli::SharingAction::Enable { port } => helper_enable(port, &deployment),
        crate::cli::SharingAction::Disable { port } => helper_disable(port, &deployment),
        crate::cli::SharingAction::StartIphlpsvc => helper_start_iphlpsvc(),
        crate::cli::SharingAction::Purge => helper_purge(&deployment),
        // status 只读，由 cli::run_sharing 直接打印，不进提权助手。
        crate::cli::SharingAction::Status => Ok(()),
    };
    let message = outcome.err().unwrap_or_default();
    let exit_code = i32::from(!message.is_empty());
    if !message.is_empty() {
        eprintln!("{message}");
    }
    if let Some(path) = result_file {
        let output = crate::platform::elevate::ElevatedOutput {
            exit_code,
            stdout: String::new(),
            stderr: if message.is_empty() {
                String::new()
            } else {
                format!("{message}\n")
            },
        };
        if let Err(error) = crate::platform::elevate::write_result_file(&path, &output) {
            eprintln!("写结果文件失败：{error}");
        }
    }
    exit_code
}

// 拆到子模块后，其他模块仍按 sharing::<名字> 引用（cli.rs、gui/mod.rs 与 tests）：在根上重导出。
pub(crate) use firewall::*;
#[cfg(windows)]
pub(crate) use helper::{
    helper_disable, helper_enable, helper_purge, helper_start_iphlpsvc, purge_elevated,
};
pub(crate) use records::*;
