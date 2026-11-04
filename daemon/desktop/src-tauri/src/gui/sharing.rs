//! 局域网共享：用 netsh portproxy 把 0.0.0.0:<port> 转到 127.0.0.1:<port>，并放行防火墙。
//!
//! 目标写环回：wslrelay 已在 Windows 侧监听 127.0.0.1:<port>，
//! 所以规则不依赖 WSL 虚拟网卡地址，WSL 重启或整机重启都不失效。
//! 规则身份 = 防火墙规则名（带部署代号）+ 侧车 json；portproxy 本身没有名字，只能按端口匹配。
//!
//! 纯判定（解析、四条件、状态）在 `crate::lan_sharing`，这里只做命令执行、提权与落盘。

use std::ffi::OsStr;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::lan_sharing::{
    decide, decode_wsl_list, enabled_from, is_relay_process, parse_netstat_listeners,
    parse_tasklist_services, parse_wsl_default_state, record_path, service_contains, Facts,
    SharingRecord, SharingState, PROXY_ADDRESS, PROXY_SERVICE, RELAY_ADDRESS,
};

const RULE_PREFIX: &str = "BeeCodeAI-";
const DEFAULT_PORT: u16 = 9630;
const ELEVATED_TIMEOUT: Duration = Duration::from_secs(120);
/// 启动窗口：WSL 冷启动实测 6–7 秒，留足余量；超时才报「转发未就绪」。
const STARTUP_WINDOW: Duration = Duration::from_secs(30);
const POLL_INTERVAL: Duration = Duration::from_millis(250);

/// 首次观察到环回不可达的时间。环回恢复可达（或用户主动停止服务端）时清空。
static FIRST_UNREACHABLE_AT: Mutex<Option<Instant>> = Mutex::new(None);

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SharingStatus {
    pub supported: bool,
    /// 有暴露规则或服务端已安装时可见。
    pub visible: bool,
    /// 开关状态：本部署有暴露规则（侧车记录或带代号的放行规则）。
    pub enabled: bool,
    /// 健康状态：决定界面说明文案，见 `crate::lan_sharing::SharingState`。
    pub state: SharingState,
    pub listen_port: u16,
    pub lan_url: Option<String>,
    pub firewall_allowed: bool,
    pub blocked_by_rule: bool,
    pub iphlpsvc_running: bool,
    pub server_present: bool,
    pub error: Option<String>,
}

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
    crate::host::paths::deployment().unwrap_or_else(|_| "prod".to_owned())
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

/// wslrelay 是否真的绑在 `127.0.0.1:<port>` 上。
///
/// 不能用 TCP connect 判：portproxy 映射在时 iphlpsvc 监听 `0.0.0.0:<port>`，
/// 连 `127.0.0.1` 由它接住 —— 真机实测「映射在、wslrelay 死」时连接照样成功。
/// 那样 `helper_enable` 的把关会放行，静默装出「已开启，但没就绪」。
/// 归属只能看 netstat。
fn relay_bound(port: u16) -> bool {
    listeners_for(port)
        .map(|items| {
            items
                .iter()
                .any(|item| item.address == RELAY_ADDRESS && is_relay_process(&item.process))
        })
        .unwrap_or(false)
}

fn contains_mapping(portproxy: &str, port: u16) -> bool {
    let listen = PROXY_ADDRESS;
    let target = RELAY_ADDRESS;
    let port = port.to_string();
    portproxy.lines().any(|line| {
        let fields: Vec<&str> = line.split_whitespace().collect();
        fields.len() >= 4
            && fields[0] == listen
            && fields[1] == port
            && fields[2] == target
            && fields[3] == port
    })
}

fn portproxy_has_mapping(port: u16) -> Result<bool, String> {
    let text = run_hidden("netsh", &["interface", "portproxy", "show", "v4tov4"])?;
    Ok(contains_mapping(&text, port))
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

/// 默认发行版是否被系统回收（`Stopped`）。`wsl -l -v` 只读，不会把 VM 拉起来。
fn wsl_default_stopped() -> bool {
    run_capture("wsl", &["-l", "-v"])
        .ok()
        .map(|output| decode_wsl_list(&output.stdout))
        .and_then(|text| parse_wsl_default_state(&text))
        .map(|state| state.eq_ignore_ascii_case("Stopped"))
        .unwrap_or(false)
}

fn within_starting_window() -> bool {
    let mut slot = match FIRST_UNREACHABLE_AT.lock() {
        Ok(slot) => slot,
        Err(error) => error.into_inner(),
    };
    match *slot {
        None => {
            *slot = Some(Instant::now());
            true
        }
        Some(at) => at.elapsed() < STARTUP_WINDOW,
    }
}

/// 环回恢复可达（或用户主动停止服务端）时清空启动窗口。
fn clear_starting_window() {
    let mut slot = match FIRST_UNREACHABLE_AT.lock() {
        Ok(slot) => slot,
        Err(error) => error.into_inner(),
    };
    *slot = None;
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
    // 关着且没有证据时不去读 WSL（每次都要起子进程），这是常见路径。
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
    let relay_ok = listeners
        .as_ref()
        .map(|items| {
            items
                .iter()
                .any(|item| item.address == RELAY_ADDRESS && is_relay_process(&item.process))
        })
        .unwrap_or(false);
    if relay_ok {
        clear_starting_window();
    }
    let wsl_stopped = !relay_ok && wsl_default_stopped();
    // 只有在「规则在、转发监听在、但环回没绑上」时才算启动窗口，否则会把规则缺失也说成正在启动。
    let starting = !relay_ok && !wsl_stopped && mapping_ok && proxy_ok && within_starting_window();
    status.state = decide(&Facts {
        enabled: status.enabled,
        mapping: mapping_ok,
        proxy_owned_by_iphlpsvc: proxy_ok,
        relay_owned_by_wslrelay: relay_ok,
        firewall_allowed,
        iphlpsvc_running: status.iphlpsvc_running,
        wsl_stopped,
        starting,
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

/// 提权执行自身子命令，结果通过 --result-file 回传（提权进程无法回传 stdout）。
#[cfg(windows)]
fn run_elevated(extra: &[String]) -> Result<SharingStatus, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_CANCELLED, WAIT_OBJECT_0,
    };
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
    use windows_sys::Win32::UI::Shell::{
        ShellExecuteExW, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE;

    fn wide(value: &std::ffi::OsStr) -> Vec<u16> {
        value.encode_wide().chain(std::iter::once(0)).collect()
    }

    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let result_path = std::env::temp_dir().join(format!(
        "beecodeai-sharing-{}-{nanos}.json",
        std::process::id()
    ));
    let mut args: Vec<String> = extra.to_vec();
    args.push("--result-file".to_owned());
    args.push(result_path.to_string_lossy().into_owned());
    let parameters = args
        .iter()
        .map(|argument| crate::windows_host::quote_arg(argument))
        .collect::<Vec<_>>()
        .join(" ");

    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    let verb = wide(std::ffi::OsStr::new("runas"));
    let file = wide(exe.as_os_str());
    let parameters = wide(std::ffi::OsStr::new(&parameters));
    let mut info: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
    info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
    info.fMask = SEE_MASK_NOCLOSEPROCESS;
    info.lpVerb = verb.as_ptr();
    info.lpFile = file.as_ptr();
    info.lpParameters = parameters.as_ptr();
    info.nShow = SW_HIDE;
    let started = unsafe { ShellExecuteExW(&mut info) };
    if started == 0 {
        let error = unsafe { GetLastError() };
        if error == ERROR_CANCELLED {
            return Err("已取消管理员授权".to_owned());
        }
        return Err(format!("启动管理员进程失败（Win32 {error}）"));
    }
    let process = info.hProcess;
    if process.is_null() {
        return Err("管理员进程未启动".to_owned());
    }
    let waited = unsafe { WaitForSingleObject(process, ELEVATED_TIMEOUT.as_millis() as u32) };
    let mut exit_code = 0u32;
    unsafe {
        GetExitCodeProcess(process, &mut exit_code);
        CloseHandle(process);
    }
    if waited != WAIT_OBJECT_0 {
        return Err("管理员操作超时".to_owned());
    }
    let text = std::fs::read_to_string(&result_path)
        .map_err(|error| format!("管理员操作未返回结果（exit {exit_code}）：{error}"))?;
    let _ = std::fs::remove_file(&result_path);
    let value: serde_json::Value =
        serde_json::from_str(&text).map_err(|error| format!("管理员结果无法解析：{error}"))?;
    let ok = value
        .get("ok")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    if !ok {
        let message = value
            .get("message")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("管理员操作失败")
            .to_owned();
        return Err(message);
    }
    Ok(read_status())
}

#[cfg(not(windows))]
fn run_elevated(_extra: &[String]) -> Result<SharingStatus, String> {
    Err("只有 Windows 需要端口共享".to_owned())
}

/// 开启共享：先在本进程等环回就绪（最多 30 秒），再提权建规则。
///
/// 等待放主进程而不是提权助手：助手只做「最后一步建规则」，避免两套轮询口径；
/// 已随 WSL 停止时立刻失败，不空等满 30 秒。
pub fn enable() -> Result<SharingStatus, String> {
    let port = DEFAULT_PORT;
    wait_relay_ready(port)?;
    run_elevated(&[
        "--sharing-enable".to_owned(),
        "--port".to_owned(),
        port.to_string(),
        "--deployment".to_owned(),
        deployment(),
    ])
}

fn wait_relay_ready(port: u16) -> Result<(), String> {
    if wsl_default_stopped() {
        return Err("本机服务端已随 WSL 停止，先启动服务端再开启共享".to_owned());
    }
    let deadline = Instant::now() + STARTUP_WINDOW;
    loop {
        if relay_bound(port) {
            clear_starting_window();
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "服务端 {} 秒内没有就绪，先启动服务端再开启共享",
                STARTUP_WINDOW.as_secs()
            ));
        }
        std::thread::sleep(POLL_INTERVAL);
    }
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
    run_elevated(&[
        "--sharing-disable".to_owned(),
        "--port".to_owned(),
        port.to_string(),
        "--deployment".to_owned(),
        deployment.to_owned(),
    ])
}

pub fn start_iphlpsvc() -> Result<SharingStatus, String> {
    run_elevated(&["--sharing-start-iphlpsvc".to_owned()])
}

fn write_result(path: &str, ok: bool, code: Option<&str>, message: Option<&str>) {
    let value = serde_json::json!({
        "ok": ok,
        "code": code,
        "message": message,
    });
    let _ = std::fs::write(
        path,
        serde_json::to_string_pretty(&value).unwrap_or_default(),
    );
}

/// 提权助手：建规则。成功返回空；失败返回 (code, message)。
#[cfg(windows)]
pub fn helper_enable(port: u16, deployment: &str) -> Result<(), (String, String)> {
    if port == 0 {
        return Err(("Unexpected".to_owned(), "端口无效".to_owned()));
    }
    let name = rule_name(deployment, port);
    // 先清掉历史重复规则，避免同名 Allow 叠加。
    delete_firewall_rules(&name);
    // 必须先确认 wslrelay 已在 127.0.0.1:<port> 上监听：portproxy 先占 0.0.0.0 的话，
    // wslrelay 就绑不上环回，转发会指向空气。主进程已等过，这里是最后一道闸。
    // 判据看 netstat 归属，不看 TCP connect（映射在时 iphlpsvc 会替它应答）。
    if !relay_bound(port) {
        return Err((
            "ServerNotRunning".to_owned(),
            "服务端没有就绪，先启动服务端再开启共享".to_owned(),
        ));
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
            &format!("connectport={port}"),
        ],
    ) {
        return Err(("Unexpected".to_owned(), error));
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
        return Err(("FirewallDenied".to_owned(), error));
    }
    let record = SharingRecord {
        deployment: deployment.to_owned(),
        port,
        target_address: RELAY_ADDRESS.to_owned(),
        target_port: port,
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
        return Err(("Unexpected".to_owned(), error));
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
            Err(error) => return Err(("Unexpected".to_owned(), error)),
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    if !owner_is_iphlpsvc {
        let _ = remove_firewall_rule(&name);
        let _ = remove_proxy(port);
        remove_record(deployment);
        return Err((
            "PortInUse".to_owned(),
            format!("端口 {port} 被其它程序占用，转发没有生效"),
        ));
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
pub fn helper_enable(_port: u16, _deployment: &str) -> Result<(), (String, String)> {
    Err((
        "Unexpected".to_owned(),
        "只有 Windows 需要端口共享".to_owned(),
    ))
}

#[cfg(windows)]
pub fn helper_disable(port: u16, deployment: &str) -> Result<(), (String, String)> {
    let name = rule_name(deployment, port);
    delete_firewall_rules(&name);
    let _ = remove_proxy(port);
    remove_record(deployment);
    Ok(())
}

#[cfg(not(windows))]
pub fn helper_disable(_port: u16, _deployment: &str) -> Result<(), (String, String)> {
    Ok(())
}

#[cfg(windows)]
pub fn helper_start_iphlpsvc() -> Result<(), (String, String)> {
    let _ = run_hidden("sc", &["start", "iphlpsvc"]);
    if iphlpsvc_running() {
        return Ok(());
    }
    Err((
        "IpHelperStopped".to_owned(),
        "IP Helper 服务没有启动成功，请在服务里手动启动".to_owned(),
    ))
}

#[cfg(not(windows))]
pub fn helper_start_iphlpsvc() -> Result<(), (String, String)> {
    Ok(())
}

/// 卸载清理：走提权助手（runas）删规则。
///
/// netsh 删防火墙规则需要管理员；无提权时只会得到「需要提升」并留下规则，
/// 所以这里必须提权，并把失败原因交给调用方记日志，而不是吞掉。
#[cfg(windows)]
pub fn purge_elevated() -> Result<(), String> {
    purge_for(&deployment())
}

/// 按部署清理：优先用该部署的侧车记录，读不到按「默认端口 + 该代号」兜底——
/// 侧车丢了但规则还在时也得能删。
#[cfg(windows)]
pub fn purge_for(deployment: &str) -> Result<(), String> {
    let (port, deployment) = match read_record(deployment) {
        Some(record) => (record.port, record.deployment),
        None => (DEFAULT_PORT, deployment.to_owned()),
    };
    let manual = format!(
        "netsh advfirewall firewall delete rule name={} ; netsh interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport={}",
        rule_name(&deployment, port),
        port
    );
    disable_for(port, &deployment)
        .map(|_| ())
        .map_err(|error| format!("{error}；可手动清理：{manual}"))
}

#[cfg(not(windows))]
pub fn purge_elevated() -> Result<(), String> {
    Ok(())
}

#[cfg(not(windows))]
pub fn purge_for(_deployment: &str) -> Result<(), String> {
    Ok(())
}

/// 供 main.rs 的提权助手入口调用：解析参数、执行、写结果文件。
#[cfg(windows)]
pub fn run_helper(args: &[String]) {
    let mut mode = "";
    let mut port = DEFAULT_PORT;
    let mut deployment = deployment();
    let mut result_file = String::new();
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--sharing-enable" => mode = "enable",
            "--sharing-disable" => mode = "disable",
            "--sharing-start-iphlpsvc" => mode = "start",
            "--sharing-purge" => mode = "purge",
            "--port" => {
                if let Some(value) = args.get(index + 1) {
                    port = value.parse().unwrap_or(DEFAULT_PORT);
                    index += 1;
                }
            }
            "--deployment" => {
                if let Some(value) = args.get(index + 1) {
                    deployment = value.clone();
                    index += 1;
                }
            }
            "--result-file" => {
                if let Some(value) = args.get(index + 1) {
                    result_file = value.clone();
                    index += 1;
                }
            }
            _ => {}
        }
        index += 1;
    }
    if result_file.is_empty() {
        return;
    }
    let outcome = match mode {
        "enable" => helper_enable(port, &deployment),
        "disable" => helper_disable(port, &deployment),
        "start" => helper_start_iphlpsvc(),
        // 卸载清理：按传进来的代号清，不重新推算。
        "purge" => purge_for(&deployment).map_err(|error| ("Unexpected".to_owned(), error)),
        _ => Err(("Unexpected".to_owned(), "未知的共享子命令".to_owned())),
    };
    match outcome {
        Ok(()) => write_result(&result_file, true, None, None),
        Err((code, message)) => write_result(&result_file, false, Some(&code), Some(&message)),
    }
}

#[cfg(not(windows))]
pub fn run_helper(_args: &[String]) {}
