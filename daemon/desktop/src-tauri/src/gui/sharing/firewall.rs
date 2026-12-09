//! 防火墙与 portproxy：规则查询、监听归属、清理。
//!
//! 来源：拆分前的 `gui/sharing.rs` 第 225–518、791–829 行，逐行搬移，未改行为。

use std::ffi::OsStr;

use super::records::Listener;
#[cfg(windows)]
use super::records::{PortEnvironment, PortOwner};
use super::server_host_port;
use super::*;

/// 跑一条命令，保留原始字节（`wsl -l -v` 是 UTF-16LE，不能先按 UTF-8 解）。
pub(crate) fn run_capture(program: &str, args: &[&str]) -> Result<std::process::Output, String> {
    crate::platform::hidden_command(OsStr::new(program))
        .args(args)
        .output()
        .map_err(|error| format!("执行 {program} 失败：{error}"))
}


pub(crate) fn run_hidden(program: &str, args: &[&str]) -> Result<String, String> {
    let output = run_capture(program, args)?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        return Err(if stderr.is_empty() {
            format!("{program} 退出码 {}", output.status)
        } else {
            stderr
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}


/// 删掉所有同名防火墙规则。netsh add 会累积重复规则，只删一次会留下仍在生效的规则。
///
/// 规则本来就不存在不算失败；删了还在才算失败（调用方要把它报出来，不能留尾巴）。
#[cfg(windows)]
pub(crate) fn delete_firewall_rules(name: &str) -> Result<(), String> {
    for _ in 0..16 {
        let listing = run_hidden(
            "netsh",
            &[
                "advfirewall",
                "firewall",
                "show",
                "rule",
                &format!("name={name}"),
            ],
        )
        .unwrap_or_default();
        if !listing.contains(name) {
            return Ok(());
        }
        run_hidden(
            "netsh",
            &[
                "advfirewall",
                "firewall",
                "delete",
                "rule",
                &format!("name={name}"),
            ],
        )?;
    }
    Err(format!("防火墙规则 {name} 没有清理干净"))
}


/// 映射是否存在：监听 0.0.0.0:<LAN 端口>，目标是 127.0.0.1:<服务端发布端口>。
///
/// 两个端口分开之后，共享规则不再占用服务端发布端口，服务端重启不会丢环回。
pub(crate) fn contains_mapping(portproxy: &str, listen_port: u16, target_port: u16) -> bool {
    parse_portproxy(portproxy).iter().any(|entry| {
        entry.listen_port == listen_port
            && entry.target_address == RELAY_ADDRESS
            && entry.target_port == target_port
    })
}


pub(crate) fn portproxy_has_mapping(listen_port: u16) -> Result<bool, String> {
    let text = run_hidden("netsh", &["interface", "portproxy", "show", "v4tov4"])?;
    Ok(contains_mapping(&text, listen_port, server_host_port()))
}


/// 取该端口上的监听及归属：`netstat -ano` 给地址 + PID，`tasklist /svc` 给进程名 + 服务名。
/// 全程不解析本地化词（`LISTENING`、CSV 字段、服务名都是 ASCII）。
pub(crate) fn listeners_for(port: u16) -> Result<Vec<Listener>, String> {
    let netstat = run_hidden("netstat", &["-ano"])?;
    let entries = parse_netstat_listeners(&netstat, port);
    let mut cache: std::collections::BTreeMap<u32, (String, Option<String>)> =
        std::collections::BTreeMap::new();
    let mut listeners = Vec::new();
    for entry in entries {
        let (process, service) = match cache.get(&entry.pid) {
            Some(value) => value.clone(),
            None => {
                let pid = entry.pid.to_string();
                let output = run_capture(
                    "tasklist",
                    &["/svc", "/fi", &format!("PID eq {pid}"), "/fo", "csv", "/nh"],
                )?;
                let text = String::from_utf8_lossy(&output.stdout);
                // 进程可能在 netstat 之后退出：这不是错误，跳过这条监听即可。
                let Some(value) = parse_tasklist_services(&text) else {
                    continue;
                };
                cache.insert(entry.pid, value.clone());
                value
            }
        };
        listeners.push(Listener {
            address: entry.address,
            process,
            service,
        });
    }
    Ok(listeners)
}


pub(crate) fn iphlpsvc_running() -> bool {
    run_capture("sc", &["query", "iphlpsvc"])
        .map(|output| String::from_utf8_lossy(&output.stdout).contains("RUNNING"))
        .unwrap_or(false)
}


#[cfg(windows)]
pub(crate) struct FirewallFacts {
    allowed: bool,
    blocked: bool,
}


/// 读防火墙事实：本部署的放行规则是否存在且启用、是否有针对本程序的启用 Block 规则。
///
/// 走 COM（`INetFwPolicy2`）而不是 `netsh`/PowerShell：`netsh` 输出是本地化文本且编码混杂，
/// PowerShell 在开机窗口和企业策略下会被拦。COM 直接给枚举值，locale 无关。
#[cfg(windows)]
pub(crate) fn firewall_facts(rule: &str) -> Result<FirewallFacts, String> {
    use windows::core::{Interface, BSTR};
    use windows::Win32::NetworkManagement::WindowsFirewall::{
        INetFwPolicy2, INetFwRule, NetFwPolicy2, NET_FW_ACTION_ALLOW, NET_FW_ACTION_BLOCK,
        NET_FW_RULE_DIR_IN,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
    };

    // 命令跑在线程池线程上，必须在该线程初始化 COM；已初始化时返回 RPC_E_CHANGED_MODE，
    // 按「已初始化」处理，不要 CoUninitialize（会把别人的 COM 关掉）。
    let initialized = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
    let result = (|| -> Result<FirewallFacts, String> {
        let policy: INetFwPolicy2 = unsafe {
            CoCreateInstance(&NetFwPolicy2, None, CLSCTX_ALL).map_err(|error| error.to_string())?
        };
        let rules = unsafe { policy.Rules().map_err(|error| error.to_string())? };
        let mut facts = FirewallFacts {
            allowed: false,
            blocked: false,
        };
        // 本部署的放行规则名是确定的，先按名字取。
        if let Ok(rule) = unsafe { rules.Item(&BSTR::from(rule)) } {
            let enabled = unsafe { rule.Enabled() }
                .map(|value| value.as_bool())
                .unwrap_or(false);
            let action = unsafe { rule.Action() }.unwrap_or(NET_FW_ACTION_BLOCK);
            let direction = unsafe { rule.Direction() }.unwrap_or(NET_FW_RULE_DIR_IN);
            facts.allowed =
                enabled && action == NET_FW_ACTION_ALLOW && direction == NET_FW_RULE_DIR_IN;
        }
        let exe = std::env::current_exe()
            .map(|path| {
                path.to_string_lossy()
                    .replace('/', "\\")
                    .to_ascii_lowercase()
            })
            .unwrap_or_default();
        // Block 规则名字未知，需要枚举；只看启用的入站 Block。
        let enumerator: windows::Win32::System::Ole::IEnumVARIANT =
            unsafe { rules._NewEnum().map_err(|error| error.to_string())?.cast() }
                .map_err(|error| error.to_string())?;
        let mut fetched = 0u32;
        loop {
            let mut slot = [windows::Win32::System::Variant::VARIANT::default()];
            let next = unsafe { enumerator.Next(&mut slot, &mut fetched) };
            if next.is_err() || fetched == 0 {
                break;
            }
            let dispatch = unsafe { (*slot[0].Anonymous.Anonymous.Anonymous.pdispVal).clone() };
            let Some(dispatch) = dispatch else {
                continue;
            };
            let Ok(rule) = dispatch.cast::<INetFwRule>() else {
                continue;
            };
            let direction = unsafe { rule.Direction() }.unwrap_or(NET_FW_RULE_DIR_IN);
            let enabled = unsafe { rule.Enabled() }
                .map(|value| value.as_bool())
                .unwrap_or(false);
            let action = unsafe { rule.Action() }.unwrap_or(NET_FW_ACTION_ALLOW);
            if direction != NET_FW_RULE_DIR_IN || !enabled || action != NET_FW_ACTION_BLOCK {
                continue;
            }
            let application = unsafe { rule.ApplicationName() }
                .map(|value| value.to_string())
                .unwrap_or_default();
            if !application.is_empty() && application.replace('/', "\\").to_ascii_lowercase() == exe
            {
                facts.blocked = true;
                break;
            }
        }
        Ok(facts)
    })();
    if initialized {
        unsafe { CoUninitialize() };
    }
    result
}


/// 按防火墙规则名找回本部署的共享端口（侧车丢了时用）。
///
/// 规则名带部署代号和端口，是本部署唯一带名字的规则身份。
#[cfg(windows)]
pub(crate) fn firewall_rule_ports(deployment: &str) -> Result<Vec<u16>, String> {
    let listing = run_hidden(
        "netsh",
        &["advfirewall", "firewall", "show", "rule", "name=all"],
    )?;
    Ok(parse_rule_ports(&listing, deployment))
}


#[cfg(windows)]
pub(crate) fn read_status() -> SharingStatus {
    let deployment = deployment();
    let record = read_record(&deployment);
    // 侧车丢了但规则还在：按规则名找回实际端口，不能把开着的共享显示成首选端口的占位。
    let rule_ports = if record.is_some() {
        Vec::new()
    } else {
        firewall_rule_ports(&deployment).unwrap_or_default()
    };
    let port = record
        .as_ref()
        .map(|item| item.port)
        .or_else(|| rule_ports.first().copied())
        .or_else(|| read_port_choice(&deployment).map(|choice| choice.port))
        .unwrap_or_else(|| preferred_sharing_port(&deployment));
    let mut status = SharingStatus {
        supported: true,
        listen_port: port,
        server_present: crate::gui::local_server::env_present(),
        lan_url: crate::gui::local_server::windows_lan_ip().map(|ip| format!("http://{ip}:{port}")),
        ..Default::default()
    };
    status.iphlpsvc_running = iphlpsvc_running();

    let mapping = portproxy_has_mapping(port);
    let listeners = listeners_for(port);
    let firewall = firewall_facts(&rule_name(&deployment, port));
    for error in [
        mapping.as_ref().err(),
        listeners.as_ref().err(),
        firewall.as_ref().err(),
    ]
    .into_iter()
    .flatten()
    {
        status.error = Some(match status.error.take() {
            Some(existing) => format!("{existing}；{error}"),
            None => error.clone(),
        });
    }
    let firewall_allowed = firewall
        .as_ref()
        .map(|facts| facts.allowed)
        .unwrap_or(false);
    status.firewall_allowed = firewall_allowed;
    status.blocked_by_rule = firewall
        .as_ref()
        .map(|facts| facts.blocked)
        .unwrap_or(false);
    // 开关只看能归因到本部署的证据；映射是端口级的，不能让一个部署误认另一个部署的共享。
    status.enabled = enabled_from(record.is_some() || !rule_ports.is_empty(), firewall_allowed);
    status.visible = status.enabled || status.server_present;
    // 采集失败时「到底开没开」读不到：说「未开启」会把可能还开着的端口藏起来。
    if status.error.is_some() {
        status.state = SharingState::Unknown;
        return status;
    }
    // 关着时不用再看监听归属：这是常见路径。
    if !status.enabled {
        status.state = SharingState::Off;
        return status;
    }

    let mapping_ok = mapping.unwrap_or(false);
    let proxy_ok = listeners
        .as_ref()
        .map(|items| {
            items.iter().any(|item| {
                item.address == PROXY_ADDRESS
                    && service_contains(item.service.as_deref(), PROXY_SERVICE)
            })
        })
        .unwrap_or(false);
    status.state = decide(&Facts {
        enabled: status.enabled,
        mapping: mapping_ok,
        proxy_owned_by_iphlpsvc: proxy_ok,
        firewall_allowed,
        iphlpsvc_running: status.iphlpsvc_running,
        collecting_failed: status.error.is_some(),
    });
    status
}


#[cfg(not(windows))]
pub(crate) fn read_status() -> SharingStatus {
    SharingStatus {
        supported: false,
        visible: false,
        ..Default::default()
    }
}


#[cfg(windows)]
pub(crate) fn proxy_listen_ports() -> Result<Vec<u16>, String> {
    let text = run_hidden("netsh", &["interface", "portproxy", "show", "v4tov4"])?;
    Ok(parse_portproxy(&text)
        .into_iter()
        .map(|entry| entry.listen_port)
        .collect())
}


#[cfg(windows)]
pub(crate) fn remove_proxy(port: u16) -> Result<String, String> {
    run_hidden(
        "netsh",
        &[
            "interface",
            "portproxy",
            "delete",
            "v4tov4",
            "listenaddress=0.0.0.0",
            &format!("listenport={port}"),
        ],
    )
}


#[cfg(windows)]
pub(crate) fn remove_firewall_rule(name: &str) -> Result<String, String> {
    run_hidden(
        "netsh",
        &[
            "advfirewall",
            "firewall",
            "delete",
            "rule",
            &format!("name={name}"),
        ],
    )
}
