//! 提权助手动作：开启/关闭共享、启动 IP Helper、卸载清理与助手入口。
//!
//! 来源：拆分前的 `gui/sharing.rs` 第 579–626、834–963 行，逐行搬移，未改行为。

#[cfg(windows)]
use std::ffi::OsStr;
#[cfg(windows)]
use std::path::PathBuf;
#[cfg(windows)]
use std::time::Duration;

#[cfg(windows)]
use crate::lan_sharing::{
    in_sharing_range, is_relay_process, service_contains, sharing_candidates, sharing_range,
    PROXY_ADDRESS, PROXY_SERVICE, RELAY_ADDRESS,
};

#[cfg(windows)]
use super::firewall::{
    delete_firewall_rules, firewall_rule_ports, iphlpsvc_running, listeners_for, proxy_listen_ports,
    read_status, remove_firewall_rule, remove_proxy, run_hidden, FirewallFacts,
};
#[cfg(windows)]
use super::records::{
    read_port_choice, read_record, remove_port_choice, remove_record, write_port_choice,
    write_record, PortEnvironment, PortOwner,
};
#[cfg(windows)]
use crate::lan_sharing::SharingRecord;
#[cfg(windows)]
use super::{deployment, elevate_sharing, rule_name, server_host_port};
#[cfg(windows)]
use super::*;

/// 提权助手：建规则。显式端口严格只用它；省略时在共享段内自动选。
#[cfg(windows)]
pub fn helper_enable(port: Option<u16>, deployment: &str) -> Result<(), String> {
    if port == Some(0) {
        return Err("端口无效".to_owned());
    }
    // 部署的服务端发布端口（config/deploy.env 的 PORT）。手敲命令装的部署可能没走 Windows 的
    // 端口约定，这里必须读实际值，否则会建出一条抢服务端端口的错误规则。
    let target = server_host_port();
    // 监听端口与转发目标必须错开：目标由 wslrelay 绑定，共用端口时会互相抢。
    if port == Some(target) {
        return Err("共享端口不能与服务端端口相同".to_owned());
    }
    // IP Helper 没运行：portproxy 建了也不会有监听，5 秒后只会误报「端口被其它程序占用」。
    if !iphlpsvc_running() {
        return Err(
            "Windows 的端口转发服务（IP Helper）没有运行，其他设备暂时连不上。启动该服务后再试。"
                .to_owned(),
        );
    }
    // 目标端口要么空着（服务端没起），要么必须是 wslrelay；被别的程序占着时拒绝，
    // 否则局域网流量会被转到那个程序上。只在开启时检查一次。
    match listeners_for(target) {
        Ok(items) if items.iter().any(|item| !is_relay_process(&item.process)) => {
            return Err(format!("本机端口 {target} 被其他程序占用，共享无法开启"));
        }
        Ok(_) => {}
        Err(error) => return Err(error),
    }
    let environment = PortEnvironment::collect(deployment)?;
    let mut owner = PortOwner::default();
    let mut is_iphlpsvc = |pid: u32| owner.is_iphlpsvc(pid);
    let (chosen, remember) = match port {
        Some(port) => {
            // 显式端口的「已存在」只能是本部署自己的规则：别人的映射要失败，不静默接管。
            if !environment.usable(port, target, &mut is_iphlpsvc) {
                return Err(format!("端口 {port} 被占用或已有其它转发，换一个端口再试"));
            }
            (port, false)
        }
        None => (
            select_sharing_port(&environment, deployment, target, &mut is_iphlpsvc)?,
            true,
        ),
    };
    install_sharing(chosen, target, deployment, &environment, remember)
}


/// 自动选端口：活动侧车 → 本部署规则 → 选择文件 → 首选起段内顺延。
///
/// 只跳过真正被占用的端口；端口上的监听若归 IP Helper 且转发目标就是本机服务端，
/// 那是本部署上一轮留下的，直接接管，不算冲突。
#[cfg(windows)]
pub(crate) fn select_sharing_port(
    environment: &PortEnvironment,
    deployment: &str,
    target: u16,
    is_iphlpsvc: &mut dyn FnMut(u32) -> bool,
) -> Result<u16, String> {
    let (start, end) = sharing_range(deployment);
    let mut ordered: Vec<u16> = Vec::new();
    if let Some(record) = read_record(deployment) {
        push_candidate(&mut ordered, deployment, record.port);
    }
    for port in &environment.rule_ports {
        push_candidate(&mut ordered, deployment, *port);
    }
    if let Some(choice) = read_port_choice(deployment) {
        // 选择文件里的端口被占：删掉文件，从首选重选，而不是顺着它往后找。
        if environment.usable(choice.port, target, is_iphlpsvc) {
            push_candidate(&mut ordered, deployment, choice.port);
        } else {
            remove_port_choice(deployment);
        }
    }
    for port in sharing_candidates(deployment) {
        push_candidate(&mut ordered, deployment, port);
    }
    ordered
        .into_iter()
        .find(|port| environment.usable(*port, target, is_iphlpsvc))
        .ok_or_else(|| {
            format!("本部署的共享端口段（{start}–{end}）没有可用端口，用 --port 指定一个端口")
        })
}


#[cfg(windows)]
pub(crate) fn push_candidate(ordered: &mut Vec<u16>, deployment: &str, port: u16) {
    if in_sharing_range(deployment, port) && !ordered.contains(&port) {
        ordered.push(port);
    }
}


/// 建转发与放行，成功后写活动侧车、按需写/删选择文件，并清掉本部署其它端口的旧规则。
#[cfg(windows)]
pub(crate) fn install_sharing(
    port: u16,
    target: u16,
    deployment: &str,
    environment: &PortEnvironment,
    remember: bool,
) -> Result<(), String> {
    let previous = read_record(deployment).map(|item| item.port);
    let name = rule_name(deployment, port);
    // 先清掉历史重复规则，避免同名 Allow 叠加。
    delete_firewall_rules(&name)?;
    if let Err(error) = run_hidden(
        "netsh",
        &[
            "interface",
            "portproxy",
            "add",
            "v4tov4",
            "listenaddress=0.0.0.0",
            &format!("listenport={port}"),
            "connectaddress=127.0.0.1",
            &format!("connectport={target}"),
        ],
    ) {
        return Err(error);
    }
    if let Err(error) = run_hidden(
        "netsh",
        &[
            "advfirewall",
            "firewall",
            "add",
            "rule",
            &format!("name={name}"),
            "dir=in",
            "action=allow",
            "protocol=TCP",
            &format!("localport={port}"),
        ],
    ) {
        let _ = remove_proxy(port);
        return Err(error);
    }
    let record = SharingRecord {
        deployment: deployment.to_owned(),
        port,
        target_address: RELAY_ADDRESS.to_owned(),
        target_port: target,
        created_at: format!(
            "{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_secs())
                .unwrap_or(0)
        ),
    };
    if let Err(error) = write_record(&record) {
        let _ = remove_firewall_rule(&name);
        let _ = remove_proxy(port);
        return Err(error);
    }
    // 端口被其它程序占用时 portproxy add 会静默成功：用监听归属兜住。
    // 监听不是立刻出现的，最多等 5 秒再判失败。
    if !wait_for_iphlpsvc_listener(port)? {
        let _ = remove_firewall_rule(&name);
        let _ = remove_proxy(port);
        remove_record(deployment);
        return Err(format!("端口 {port} 被其它程序占用，转发没有生效"));
    }
    // 换端口后清掉本部署落在其它端口上的旧规则（含旧版本固定在 9630 的那条）。
    let mut stale = environment.rule_ports.clone();
    if let Some(previous) = previous {
        stale.push(previous);
    }
    for old in stale {
        if old != port {
            let _ = clear_port(deployment, old);
        }
    }
    // 只有自动选择才更新选择文件：显式 --port 只影响本次，不改变下次自动选择的起点。
    // 选中值 ≠ 首选才写；写失败不影响本次共享，下次回首选。
    if remember {
        write_port_choice(deployment, port);
    }
    Ok(())
}


/// 等转发监听归 IP Helper；最多 5 秒。
#[cfg(windows)]
pub(crate) fn wait_for_iphlpsvc_listener(port: u16) -> Result<bool, String> {
    for _ in 0..20 {
        let listeners = listeners_for(port)?;
        if listeners.iter().any(|item| {
            item.address == PROXY_ADDRESS
                && service_contains(item.service.as_deref(), PROXY_SERVICE)
        }) {
            return Ok(true);
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    Ok(false)
}


/// 把一个端口上的本部署规则和转发清干净，并回读确认；失败要报出来（换端口/卸载不能留尾巴）。
#[cfg(windows)]
pub(crate) fn clear_port(deployment: &str, port: u16) -> Result<(), String> {
    delete_firewall_rules(&rule_name(deployment, port))?;
    if !proxy_listen_ports()?.contains(&port) {
        return Ok(());
    }
    remove_proxy(port)?;
    if proxy_listen_ports()?.contains(&port) {
        return Err(format!("端口 {port} 的转发没有清理干净"));
    }
    Ok(())
}


#[cfg(not(windows))]
pub fn helper_enable(_port: Option<u16>, _deployment: &str) -> Result<(), String> {
    Err("只有 Windows 需要端口共享".to_owned())
}


/// 要清哪些端口：显式端口 + 活动侧车 + 防火墙规则名找回的端口。
#[cfg(windows)]
pub(crate) fn known_sharing_ports(deployment: &str, explicit: Option<u16>) -> Result<Vec<u16>, String> {
    let mut ports: Vec<u16> = Vec::new();
    if let Some(port) = explicit {
        ports.push(port);
    }
    if let Some(record) = read_record(deployment) {
        if !ports.contains(&record.port) {
            ports.push(record.port);
        }
    }
    for port in firewall_rule_ports(deployment)? {
        if !ports.contains(&port) {
            ports.push(port);
        }
    }
    Ok(ports)
}


#[cfg(windows)]
pub(crate) fn remove_sharing_ports(deployment: &str, ports: &[u16]) -> Result<(), String> {
    for port in ports {
        clear_port(deployment, *port)?;
    }
    remove_record(deployment);
    Ok(())
}


/// 关闭共享：删本部署的规则与转发，保留选择文件（下次开启沿用）。
///
/// 侧车丢了也能清：按防火墙规则名找回实际端口；没有记录也没有规则时什么都不做。
#[cfg(windows)]
pub fn helper_disable(port: Option<u16>, deployment: &str) -> Result<(), String> {
    let ports = known_sharing_ports(deployment, port)?;
    remove_sharing_ports(deployment, &ports)
}


#[cfg(not(windows))]
pub fn helper_disable(_port: Option<u16>, _deployment: &str) -> Result<(), String> {
    Ok(())
}


#[cfg(windows)]
pub fn helper_start_iphlpsvc() -> Result<(), String> {
    let _ = run_hidden("sc", &["start", "iphlpsvc"]);
    if iphlpsvc_running() {
        return Ok(());
    }
    Err("IP Helper 服务没有启动成功，请在服务里手动启动".to_owned())
}


#[cfg(not(windows))]
pub fn helper_start_iphlpsvc() -> Result<(), String> {
    Ok(())
}


/// 卸载清理：走提权助手（runas）删规则。
///
/// netsh 删防火墙规则需要管理员；无提权时只会得到「需要提升」并留下规则，
/// 所以这里必须提权，并把失败原因交给调用方记日志，而不是吞掉。
#[cfg(windows)]
pub fn purge_elevated() -> Result<(), String> {
    // 走 sharing purge 子命令，与手工清理同一条路径（助手内直接删，不再 runas）。
    elevate_sharing(&["purge".to_owned(), "--deployment".to_owned(), deployment()]).map(|_| ())
}


/// 卸载清理的执行体：助手已在提权进程里，直接删规则；失败时给出可手动执行的命令。
///
/// 端口来源和关闭一致（侧车 + 规则名），清完再删选择文件：侧车丢了也能清干净。
#[cfg(windows)]
pub(crate) fn helper_purge(deployment: &str) -> Result<(), String> {
    let ports = known_sharing_ports(deployment, None)?;
    if let Err(error) = remove_sharing_ports(deployment, &ports) {
        let commands: Vec<String> = ports
            .iter()
            .map(|port| {
                format!(
                    "netsh advfirewall firewall delete rule name={} ; netsh interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport={port}",
                    rule_name(deployment, *port)
                )
            })
            .collect();
        let hint = if commands.is_empty() {
            String::new()
        } else {
            format!("；可手动清理：{}", commands.join(" ； "))
        };
        return Err(format!("{error}{hint}"));
    }
    remove_port_choice(deployment);
    Ok(())
}
