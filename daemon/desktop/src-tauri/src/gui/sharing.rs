//! 局域网共享：用 netsh portproxy 把 0.0.0.0:<LAN 端口> 转到 127.0.0.1:<服务端发布端口>，并放行防火墙。
//!
//! 两个端口必须不同：LAN 端口给其他设备用，服务端发布端口由 wslrelay 在 Windows 侧绑定。
//! 共用同一个端口时，iphlpsvc 的 0.0.0.0 会挡住 wslrelay 的 127.0.0.1，服务端一重启转发就指向空气。
//! 目标写环回：规则不依赖 WSL 虚拟网卡地址，WSL 重启或整机重启都不失效。
//! 规则身份 = 防火墙规则名（带部署代号）+ 侧车 json；portproxy 本身没有名字，只能按端口匹配。
//!
//! 纯判定（解析、状态）在 `crate::lan_sharing`，这里只做命令执行、提权与落盘。

use std::ffi::OsStr;
use std::path::PathBuf;
use std::time::Duration;

use crate::lan_sharing::{
    decide, enabled_from, in_sharing_range, is_relay_process, parse_netstat,
    parse_netstat_listeners, parse_port_choice, parse_portproxy, parse_rule_ports,
    parse_tasklist_services, port_choice_path, preferred_sharing_port, record_path,
    service_contains, sharing_candidates, sharing_range, Facts, PortListener, ProxyEntry,
    SharingPortChoice, SharingRecord, SharingState, PROXY_ADDRESS, PROXY_SERVICE, RELAY_ADDRESS,
};

const RULE_PREFIX: &str = "BeeCodeAI-";
const ELEVATED_TIMEOUT: Duration = Duration::from_secs(120);

/// 本机服务端在 WSL 里的发布端口，取部署配置 `config/deploy.env` 的 `PORT`。
///
/// 共享监听端口必须与它不同：否则 iphlpsvc 的 0.0.0.0 会挡住 wslrelay 绑 127.0.0.1，
/// 服务端一重启就丢掉 Windows 侧入口。共享段（9530–9629）在服务端自动段（9630–9729）
/// 之下，正常部署不会撞上；显式把服务端设进共享段时才需要报错。
fn server_host_port() -> u16 {
    crate::gui::local_server::deploy_port()
}

// 状态模型由 `platform::sharing` 单点定义（headless 构建也用它），这里只做再导出。
pub use crate::platform::sharing::SharingStatus;

/// 转发监听的一条：地址、持有进程、该进程承载的服务（svchost 会有多个）。
#[derive(Debug, Clone)]
struct Listener {
    address: String,
    process: String,
    service: Option<String>,
}

fn local_app_data() -> PathBuf {
    std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir())
}

/// 侧车按部署隔离：同机两个部署各写各的，互不覆盖。
fn sidecar_path(deployment: &str) -> PathBuf {
    record_path(&local_app_data().join("BeeCodeAI"), deployment)
}

fn read_record(deployment: &str) -> Option<SharingRecord> {
    let text = std::fs::read_to_string(sidecar_path(deployment)).ok()?;
    let record: SharingRecord = serde_json::from_str(&text).ok()?;
    // 文件按代号命名，内容也必须是同一个代号；不一致按未知来源忽略。
    (record.deployment == deployment).then_some(record)
}

fn write_record(record: &SharingRecord) -> Result<(), String> {
    let path = sidecar_path(&record.deployment);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let text = serde_json::to_string_pretty(record).map_err(|error| error.to_string())?;
    std::fs::write(&path, text).map_err(|error| error.to_string())
}

fn remove_record(deployment: &str) {
    let _ = std::fs::remove_file(sidecar_path(deployment));
}

fn port_choice_path_for(deployment: &str) -> PathBuf {
    port_choice_path(&local_app_data().join("BeeCodeAI"), deployment)
}

fn read_port_choice(deployment: &str) -> Option<SharingPortChoice> {
    let text = std::fs::read_to_string(port_choice_path_for(deployment)).ok()?;
    parse_port_choice(&text, deployment)
}

/// 选中值等于首选就删文件（没有文件 = 首选）；临时文件 + rename，避免半截文件。
/// 写失败不阻断本次共享：本次仍用选中端口，下次没有文件就回首选。
fn write_port_choice(deployment: &str, port: u16) {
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

fn remove_port_choice(deployment: &str) {
    let _ = std::fs::remove_file(port_choice_path_for(deployment));
}

/// 一次采集的端口环境：监听表、portproxy 表、本部署的规则端口。
///
/// 分配端口只看当前监听和 portproxy 表，不读其它部署的配置、侧车或服务端发布端口。
struct PortEnvironment {
    listeners: std::collections::BTreeMap<u16, Vec<PortListener>>,
    proxies: Vec<ProxyEntry>,
    rule_ports: Vec<u16>,
    /// 活动侧车记录的端口：侧车在、规则被删时仍然能认出这个端口是本部署的。
    record_port: Option<u16>,
}

impl PortEnvironment {
    fn collect(deployment: &str) -> Result<Self, String> {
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

    fn proxy_target(&self, port: u16) -> Option<(&str, u16)> {
        self.proxies
            .iter()
            .find(|entry| entry.listen_port == port)
            .map(|entry| (entry.target_address.as_str(), entry.target_port))
    }

    /// 端口能不能给本部署建转发：空着，或本部署上一轮留下的（监听归 iphlpsvc、目标指向本机服务端）。
    ///
    /// 显式 `--port` 重复执行走同一条判定：本部署自己的规则接管，别人的监听/转发直接失败。
    fn usable(&self, port: u16, target: u16, is_iphlpsvc: &mut dyn FnMut(u32) -> bool) -> bool {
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
struct PortOwner {
    cache: std::collections::BTreeMap<u32, Option<String>>,
}

impl PortOwner {
    fn is_iphlpsvc(&mut self, pid: u32) -> bool {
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

fn deployment() -> String {
    crate::desktop::paths::deployment_or_prod()
}

fn rule_name(deployment: &str, port: u16) -> String {
    format!("{RULE_PREFIX}{deployment}-{port}")
}

/// 跑一条命令，保留原始字节（`wsl -l -v` 是 UTF-16LE，不能先按 UTF-8 解）。
fn run_capture(program: &str, args: &[&str]) -> Result<std::process::Output, String> {
    crate::platform::hidden_command(OsStr::new(program))
        .args(args)
        .output()
        .map_err(|error| format!("执行 {program} 失败：{error}"))
}

fn run_hidden(program: &str, args: &[&str]) -> Result<String, String> {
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
fn delete_firewall_rules(name: &str) -> Result<(), String> {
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
fn contains_mapping(portproxy: &str, listen_port: u16, target_port: u16) -> bool {
    parse_portproxy(portproxy).iter().any(|entry| {
        entry.listen_port == listen_port
            && entry.target_address == RELAY_ADDRESS
            && entry.target_port == target_port
    })
}

fn portproxy_has_mapping(listen_port: u16) -> Result<bool, String> {
    let text = run_hidden("netsh", &["interface", "portproxy", "show", "v4tov4"])?;
    Ok(contains_mapping(&text, listen_port, server_host_port()))
}

/// 取该端口上的监听及归属：`netstat -ano` 给地址 + PID，`tasklist /svc` 给进程名 + 服务名。
/// 全程不解析本地化词（`LISTENING`、CSV 字段、服务名都是 ASCII）。
fn listeners_for(port: u16) -> Result<Vec<Listener>, String> {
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

fn iphlpsvc_running() -> bool {
    run_capture("sc", &["query", "iphlpsvc"])
        .map(|output| String::from_utf8_lossy(&output.stdout).contains("RUNNING"))
        .unwrap_or(false)
}

#[cfg(windows)]
struct FirewallFacts {
    allowed: bool,
    blocked: bool,
}

/// 读防火墙事实：本部署的放行规则是否存在且启用、是否有针对本程序的启用 Block 规则。
///
/// 走 COM（`INetFwPolicy2`）而不是 `netsh`/PowerShell：`netsh` 输出是本地化文本且编码混杂，
/// PowerShell 在开机窗口和企业策略下会被拦。COM 直接给枚举值，locale 无关。
#[cfg(windows)]
fn firewall_facts(rule: &str) -> Result<FirewallFacts, String> {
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
fn firewall_rule_ports(deployment: &str) -> Result<Vec<u16>, String> {
    let listing = run_hidden(
        "netsh",
        &["advfirewall", "firewall", "show", "rule", "name=all"],
    )?;
    Ok(parse_rule_ports(&listing, deployment))
}

#[cfg(windows)]
fn read_status() -> SharingStatus {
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
fn read_status() -> SharingStatus {
    SharingStatus {
        supported: false,
        visible: false,
        ..Default::default()
    }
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
fn select_sharing_port(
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
fn push_candidate(ordered: &mut Vec<u16>, deployment: &str, port: u16) {
    if in_sharing_range(deployment, port) && !ordered.contains(&port) {
        ordered.push(port);
    }
}

/// 建转发与放行，成功后写活动侧车、按需写/删选择文件，并清掉本部署其它端口的旧规则。
#[cfg(windows)]
fn install_sharing(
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
fn wait_for_iphlpsvc_listener(port: u16) -> Result<bool, String> {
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
fn clear_port(deployment: &str, port: u16) -> Result<(), String> {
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

#[cfg(windows)]
fn proxy_listen_ports() -> Result<Vec<u16>, String> {
    let text = run_hidden("netsh", &["interface", "portproxy", "show", "v4tov4"])?;
    Ok(parse_portproxy(&text)
        .into_iter()
        .map(|entry| entry.listen_port)
        .collect())
}

#[cfg(windows)]
fn remove_proxy(port: u16) -> Result<String, String> {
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
fn remove_firewall_rule(name: &str) -> Result<String, String> {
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

#[cfg(not(windows))]
pub fn helper_enable(_port: Option<u16>, _deployment: &str) -> Result<(), String> {
    Err("只有 Windows 需要端口共享".to_owned())
}

/// 要清哪些端口：显式端口 + 活动侧车 + 防火墙规则名找回的端口。
#[cfg(windows)]
fn known_sharing_ports(deployment: &str, explicit: Option<u16>) -> Result<Vec<u16>, String> {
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
fn remove_sharing_ports(deployment: &str, ports: &[u16]) -> Result<(), String> {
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
fn helper_purge(deployment: &str) -> Result<(), String> {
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

#[cfg(test)]
mod tests {
    use super::*;

    fn environment(
        listeners: Vec<PortListener>,
        proxies: Vec<ProxyEntry>,
        rule_ports: Vec<u16>,
    ) -> PortEnvironment {
        let mut by_port = std::collections::BTreeMap::new();
        for item in listeners {
            by_port.entry(item.port).or_insert_with(Vec::new).push(item);
        }
        PortEnvironment {
            listeners: by_port,
            proxies,
            rule_ports,
            record_port: None,
        }
    }

    fn listener(port: u16, address: &str, pid: u32) -> PortListener {
        PortListener {
            port,
            address: address.to_owned(),
            pid,
        }
    }

    fn proxy(port: u16, target_port: u16) -> ProxyEntry {
        ProxyEntry {
            listen_port: port,
            target_address: "127.0.0.1".to_owned(),
            target_port,
        }
    }

    #[test]
    fn explicit_port_takes_over_own_rule_but_rejects_foreign() {
        // 本部署上一轮的转发（本部署规则名 + 监听归 iphlpsvc + 目标指向本机服务端）：重复执行要接管。
        let own = environment(
            vec![listener(9545, "0.0.0.0", 10)],
            vec![proxy(9545, 9630)],
            vec![9545],
        );
        let mut iphlpsvc = |_pid: u32| true;
        assert!(own.usable(9545, 9630, &mut iphlpsvc));

        // 别的程序在监听：显式端口要失败，不能把局域网流量转到它上面。
        let taken = environment(vec![listener(9545, "0.0.0.0", 10)], vec![], vec![]);
        let mut foreign = |_pid: u32| false;
        assert!(!taken.usable(9545, 9630, &mut foreign));

        // 别人的转发（目标不是本机服务端）：即使监听归 iphlpsvc 也不能接管。
        let other = environment(
            vec![listener(9545, "0.0.0.0", 10)],
            vec![proxy(9545, 19630)],
            vec![9545],
        );
        assert!(!other.usable(9545, 9630, &mut iphlpsvc));
    }

    #[test]
    fn other_deployment_listener_is_not_ours() {
        // 同机另一个部署的共享：监听归 iphlpsvc、目标也指向同一个服务端，但没有本部署的规则名。
        // 端口选择必须跳过它，否则两个部署会抢同一个监听端口。
        let other_deployment = environment(
            vec![listener(9530, "0.0.0.0", 10)],
            vec![proxy(9530, 9630)],
            vec![],
        );
        let mut iphlpsvc = |_pid: u32| true;
        assert!(!other_deployment.usable(9530, 9630, &mut iphlpsvc));
    }

    #[test]
    fn sidecar_record_keeps_own_port_usable_without_rule() {
        // 侧车还在、放行规则被删：端口仍然认得出是本部署的，重开时接管原端口而不是换一个。
        let mut environment = environment(
            vec![listener(9542, "0.0.0.0", 10)],
            vec![proxy(9542, 9630)],
            vec![],
        );
        let mut iphlpsvc = |_pid: u32| true;
        assert!(!environment.usable(9542, 9630, &mut iphlpsvc));
        environment.record_port = Some(9542);
        assert!(environment.usable(9542, 9630, &mut iphlpsvc));
    }

    #[test]
    fn free_port_is_usable_but_server_port_is_never() {
        let free = environment(vec![], vec![], vec![]);
        let mut iphlpsvc = |_pid: u32| true;
        assert!(free.usable(9545, 9630, &mut iphlpsvc));
        // 共享监听端口不能等于服务端发布端口。
        assert!(!free.usable(9630, 9630, &mut iphlpsvc));
        // 只剩环回监听（如 wslrelay）也不算空：显式端口会被拒绝。
        let relay = environment(vec![listener(9545, "127.0.0.1", 20)], vec![], vec![9545]);
        assert!(!relay.usable(9545, 9630, &mut iphlpsvc));
    }
}
