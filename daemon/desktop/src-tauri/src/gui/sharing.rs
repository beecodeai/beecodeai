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

use crate::platform::sharing::DEFAULT_PORT;

use crate::lan_sharing::{
    decide, enabled_from, is_relay_process, parse_netstat_listeners, parse_tasklist_services,
    record_path, service_contains, Facts, SharingRecord, SharingState, PROXY_ADDRESS,
    PROXY_SERVICE, RELAY_ADDRESS,
};

const RULE_PREFIX: &str = "BeeCodeAI-";
const ELEVATED_TIMEOUT: Duration = Duration::from_secs(120);

/// 本机服务端在 WSL 里的发布端口，取部署配置 `config/deploy.env` 的 `PORT`。
///
/// 必须与 `DEFAULT_PORT`（共享监听端口）不同：否则 iphlpsvc 的 0.0.0.0 会挡住 wslrelay
/// 绑 127.0.0.1，服务端一重启就丢掉 Windows 侧入口。配置读不到时 `deploy_port()` 回落到
/// 平台默认（Windows 19630）。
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

fn deployment() -> String {
    crate::desktop::paths::deployment().unwrap_or_else(|_| "prod".to_owned())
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
#[cfg(windows)]
fn delete_firewall_rules(name: &str) {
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
            return;
        }
        let _ = run_hidden(
            "netsh",
            &[
                "advfirewall",
                "firewall",
                "delete",
                "rule",
                &format!("name={name}"),
            ],
        );
    }
}

/// 映射是否存在：监听 0.0.0.0:<LAN 端口>，目标是 127.0.0.1:<服务端发布端口>。
///
/// 两个端口分开之后，共享规则不再占用服务端发布端口，服务端重启不会丢环回。
fn contains_mapping(portproxy: &str, listen_port: u16, target_port: u16) -> bool {
    let listen = listen_port.to_string();
    let target = target_port.to_string();
    portproxy.lines().any(|line| {
        let fields: Vec<&str> = line.split_whitespace().collect();
        fields.len() >= 4
            && fields[0] == PROXY_ADDRESS
            && fields[1] == listen
            && fields[2] == RELAY_ADDRESS
            && fields[3] == target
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

#[cfg(windows)]
fn read_status() -> SharingStatus {
    let deployment = deployment();
    let record = read_record(&deployment);
    let port = record
        .as_ref()
        .map(|item| item.port)
        .unwrap_or(DEFAULT_PORT);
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
    status.enabled = enabled_from(record.is_some(), firewall_allowed);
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
        listen_port: DEFAULT_PORT,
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
/// 规则指向服务端发布端口；服务端起没起来由服务端卡片表达，共享不依赖它。
pub fn enable() -> Result<SharingStatus, String> {
    elevate_sharing(&[
        "enable".to_owned(),
        "--port".to_owned(),
        DEFAULT_PORT.to_string(),
        "--deployment".to_owned(),
        deployment(),
    ])
}

pub fn disable() -> Result<SharingStatus, String> {
    let deployment = deployment();
    let port = read_record(&deployment)
        .map(|item| item.port)
        .unwrap_or(DEFAULT_PORT);
    disable_for(port, &deployment)
}

/// 按指定端口/部署删规则。卸载清理不能用侧车兜底：侧车丢了但规则还在时也得能删。
pub fn disable_for(port: u16, deployment: &str) -> Result<SharingStatus, String> {
    elevate_sharing(&[
        "disable".to_owned(),
        "--port".to_owned(),
        port.to_string(),
        "--deployment".to_owned(),
        deployment.to_owned(),
    ])
}

pub fn start_iphlpsvc() -> Result<SharingStatus, String> {
    elevate_sharing(&["start-iphlpsvc".to_owned()])
}

/// 提权助手：建规则。成功返回空；失败返回 (code, message)。
#[cfg(windows)]
pub fn helper_enable(port: u16, deployment: &str) -> Result<(), String> {
    if port == 0 {
        return Err("端口无效".to_owned());
    }
    let name = rule_name(deployment, port);
    // 先清掉历史重复规则，避免同名 Allow 叠加。
    delete_firewall_rules(&name);
    // 部署的服务端发布端口（config/deploy.env 的 PORT）。手敲命令装的部署可能没走 Windows 的
    // 19630 约定，这里必须读实际值，否则会建出一条抢 9630 的错误规则。
    let target = server_host_port();
    // 目标与共享监听端口相同：portproxy 会把 0.0.0.0:9630 指回 127.0.0.1:9630，
    // 正好踩 iphlpsvc 挡 wslrelay 的那个冲突。明确拒绝，不建规则。
    if target == DEFAULT_PORT {
        return Err(format!(
            "服务端发布端口是 {DEFAULT_PORT}，和局域网共享端口相同。用 --port 19630 重装本机服务端后再开启共享。"
        ));
    }
    // 监听端口与转发目标必须错开：目标由 wslrelay 绑定，共用端口时会互相抢。
    if port == target {
        return Err("共享端口不能与服务端端口相同".to_owned());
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
    let mut owner_is_iphlpsvc = false;
    for _ in 0..20 {
        match listeners_for(port) {
            Ok(items) => {
                owner_is_iphlpsvc = items.iter().any(|item| {
                    item.address == PROXY_ADDRESS
                        && service_contains(item.service.as_deref(), PROXY_SERVICE)
                });
                if owner_is_iphlpsvc {
                    break;
                }
            }
            Err(error) => return Err(error),
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    if !owner_is_iphlpsvc {
        let _ = remove_firewall_rule(&name);
        let _ = remove_proxy(port);
        remove_record(deployment);
        return Err(format!("端口 {port} 被其它程序占用，转发没有生效"));
    }
    Ok(())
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
pub fn helper_enable(_port: u16, _deployment: &str) -> Result<(), String> {
    Err("只有 Windows 需要端口共享".to_owned())
}

#[cfg(windows)]
pub fn helper_disable(port: u16, deployment: &str) -> Result<(), String> {
    let name = rule_name(deployment, port);
    delete_firewall_rules(&name);
    let _ = remove_proxy(port);
    remove_record(deployment);
    Ok(())
}

#[cfg(not(windows))]
pub fn helper_disable(_port: u16, _deployment: &str) -> Result<(), String> {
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

/// 卸载清理的执行体：助手已在提权进程里，直接删规则；失败时给出可手动执行的两条命令。
#[cfg(windows)]
fn helper_purge(deployment: &str) -> Result<(), String> {
    let (port, deployment) = match read_record(deployment) {
        Some(record) => (record.port, record.deployment),
        None => (DEFAULT_PORT, deployment.to_owned()),
    };
    helper_disable(port, &deployment).map_err(|error| {
        format!(
            "{error}；可手动清理：netsh advfirewall firewall delete rule name={} ; \
             netsh interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport={port}",
            rule_name(&deployment, port)
        )
    })
}

/// 提权助手入口：执行一个 sharing 动作，结果写 --result-file，返回进程退出码。
///
/// 只在进程已提权时执行（GUI 的 runas 或 cli.rs 的自提权拉起）；未提权由调用方处理。
#[cfg(windows)]
pub fn run_helper(action: crate::cli::SharingAction, result_file: Option<PathBuf>) -> i32 {
    let deployment = deployment();
    let outcome = match action {
        crate::cli::SharingAction::Enable { port } => {
            let port = port.unwrap_or(DEFAULT_PORT);
            if port == 0 {
                Err("端口无效".to_owned())
            } else {
                helper_enable(port, &deployment)
            }
        }
        crate::cli::SharingAction::Disable { port } => {
            let port = port.unwrap_or_else(|| {
                read_record(&deployment)
                    .map(|item| item.port)
                    .unwrap_or(DEFAULT_PORT)
            });
            helper_disable(port, &deployment)
        }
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
