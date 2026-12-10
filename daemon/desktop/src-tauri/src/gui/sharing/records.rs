//! 共享记录与端口选择：侧车文件、端口环境与占用判断。
//!
//! 来源：拆分前的 `gui/sharing.rs` 第 37–208 行，逐行搬移，未改行为。

use std::path::PathBuf;

use crate::lan_sharing::{SharingPortChoice, SharingRecord};

#[cfg(windows)]
use super::firewall::{run_capture, run_hidden};
use super::*;

/// 转发监听的一条：地址、持有进程、该进程承载的服务（svchost 会有多个）。
#[derive(Debug, Clone)]
pub(crate) struct Listener {
    pub(crate) address: String,
    pub(crate) process: String,
    pub(crate) service: Option<String>,
}

pub(crate) fn local_app_data() -> PathBuf {
    std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir())
}

/// 侧车按部署隔离：同机两个部署各写各的，互不覆盖。
pub(crate) fn sidecar_path(deployment: &str) -> PathBuf {
    record_path(&local_app_data().join("BeeCodeAI"), deployment)
}

pub(crate) fn read_record(deployment: &str) -> Option<SharingRecord> {
    let text = std::fs::read_to_string(sidecar_path(deployment)).ok()?;
    let record: SharingRecord = serde_json::from_str(&text).ok()?;
    // 文件按代号命名，内容也必须是同一个代号；不一致按未知来源忽略。
    (record.deployment == deployment).then_some(record)
}

pub(crate) fn write_record(record: &SharingRecord) -> Result<(), String> {
    let path = sidecar_path(&record.deployment);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let text = serde_json::to_string_pretty(record).map_err(|error| error.to_string())?;
    std::fs::write(&path, text).map_err(|error| error.to_string())
}

pub(crate) fn remove_record(deployment: &str) {
    let _ = std::fs::remove_file(sidecar_path(deployment));
}

pub(crate) fn port_choice_path_for(deployment: &str) -> PathBuf {
    port_choice_path(&local_app_data().join("BeeCodeAI"), deployment)
}

pub(crate) fn read_port_choice(deployment: &str) -> Option<SharingPortChoice> {
    let text = std::fs::read_to_string(port_choice_path_for(deployment)).ok()?;
    parse_port_choice(&text, deployment)
}

/// 选中值等于首选就删文件（没有文件 = 首选）；临时文件 + rename，避免半截文件。
/// 写失败不阻断本次共享：本次仍用选中端口，下次没有文件就回首选。
pub(crate) fn write_port_choice(deployment: &str, port: u16) {
    remove_port_choice(deployment);
    if port == preferred_sharing_port(deployment) {
        return;
    }
    let path = port_choice_path_for(deployment);
    let Some(parent) = path.parent() else {
        return;
    };
    let _ = std::fs::create_dir_all(parent);
    let Ok(text) = serde_json::to_string_pretty(&SharingPortChoice {
        deployment: deployment.to_owned(),
        port,
    }) else {
        return;
    };
    let temp = path.with_extension("json.tmp");
    if std::fs::write(&temp, text).is_ok() {
        let _ = std::fs::rename(&temp, &path);
    }
}

pub(crate) fn remove_port_choice(deployment: &str) {
    let _ = std::fs::remove_file(port_choice_path_for(deployment));
}

/// 一次采集的端口环境：监听表、portproxy 表、本部署的规则端口。
///
/// 分配端口只看当前监听和 portproxy 表，不读其它部署的配置、侧车或服务端发布端口。
pub(crate) struct PortEnvironment {
    pub(crate) listeners: std::collections::BTreeMap<u16, Vec<PortListener>>,
    pub(crate) proxies: Vec<ProxyEntry>,
    pub(crate) rule_ports: Vec<u16>,
    /// 活动侧车记录的端口：侧车在、规则被删时仍然能认出这个端口是本部署的。
    pub(crate) record_port: Option<u16>,
}

impl PortEnvironment {
    pub(crate) fn collect(deployment: &str) -> Result<Self, String> {
        let netstat = run_hidden("netstat", &["-ano"])?;
        let mut listeners: std::collections::BTreeMap<u16, Vec<PortListener>> =
            std::collections::BTreeMap::new();
        for item in parse_netstat(&netstat) {
            listeners.entry(item.port).or_default().push(item);
        }
        let proxies = parse_portproxy(&run_hidden(
            "netsh",
            &["interface", "portproxy", "show", "v4tov4"],
        )?);
        let listing = run_hidden(
            "netsh",
            &["advfirewall", "firewall", "show", "rule", "name=all"],
        )?;
        Ok(Self {
            listeners,
            proxies,
            rule_ports: parse_rule_ports(&listing, deployment),
            record_port: read_record(deployment).map(|record| record.port),
        })
    }

    pub(crate) fn proxy_target(&self, port: u16) -> Option<(&str, u16)> {
        self.proxies
            .iter()
            .find(|entry| entry.listen_port == port)
            .map(|entry| (entry.target_address.as_str(), entry.target_port))
    }

    /// 端口能不能给本部署建转发：空着，或本部署上一轮留下的（监听归 iphlpsvc、目标指向本机服务端）。
    ///
    /// 显式 `--port` 重复执行走同一条判定：本部署自己的规则接管，别人的监听/转发直接失败。
    pub(crate) fn usable(
        &self,
        port: u16,
        target: u16,
        is_iphlpsvc: &mut dyn FnMut(u32) -> bool,
    ) -> bool {
        if port == 0 || port == target {
            return false;
        }
        if let Some((address, proxy_target)) = self.proxy_target(port) {
            if address != RELAY_ADDRESS || proxy_target != target {
                return false;
            }
        }
        let Some(listeners) = self.listeners.get(&port) else {
            return true;
        };
        // 监听归 iphlpsvc 不代表这个转发是本部署的：同机另一个部署也走 IP Helper，
        // 目标还可能指向同一个服务端。只有本部署的放行规则（规则名带部署代号）或
        // 活动侧车记录能证明这个端口是我们建的；否则按「别人的映射」跳过。
        let ours = self.rule_ports.contains(&port) || self.record_port == Some(port);
        if !ours {
            return false;
        }
        listeners
            .iter()
            .all(|item| item.address == PROXY_ADDRESS && is_iphlpsvc(item.pid))
    }
}

/// `tasklist` 查询结果缓存：判断端口上的监听是不是 IP Helper 持有的。
#[derive(Default)]
pub(crate) struct PortOwner {
    cache: std::collections::BTreeMap<u32, Option<String>>,
}

impl PortOwner {
    pub(crate) fn is_iphlpsvc(&mut self, pid: u32) -> bool {
        if let Some(services) = self.cache.get(&pid) {
            return service_contains(services.as_deref(), PROXY_SERVICE);
        }
        let services = run_capture(
            "tasklist",
            &["/svc", "/fi", &format!("PID eq {pid}"), "/fo", "csv", "/nh"],
        )
        .ok()
        .and_then(|output| {
            parse_tasklist_services(&String::from_utf8_lossy(&output.stdout))
                .and_then(|(_, services)| services)
        });
        let owned = service_contains(services.as_deref(), PROXY_SERVICE);
        self.cache.insert(pid, services);
        owned
    }
}
