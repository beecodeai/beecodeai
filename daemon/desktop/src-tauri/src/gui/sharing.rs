//! 局域网共享：用 netsh portproxy 把 0.0.0.0:<port> 转到 127.0.0.1:<port>，并放行防火墙。
//!
//! 目标写环回：wslrelay 已在 Windows 侧监听 127.0.0.1:<port>，
//! 所以规则不依赖 WSL 虚拟网卡地址，WSL 重启或整机重启都不失效。
//! 规则身份 = 防火墙规则名（带部署代号）+ 侧车 json；portproxy 本身没有名字，只能按端口匹配。

use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

use serde::{Deserialize, Serialize};

const RULE_PREFIX: &str = "BeeCodeAI-";
const DEFAULT_PORT: u16 = 9630;
const ELEVATED_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SharingStatus {
    pub supported: bool,
    /// 有暴露规则或服务端已安装时可见。
    pub visible: bool,
    pub enabled: bool,
    pub listen_port: u16,
    pub lan_url: Option<String>,
    pub firewall_allowed: bool,
    pub blocked_by_rule: bool,
    pub port_owner: Option<String>,
    pub iphlpsvc_running: bool,
    pub server_present: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SharingRecord {
    deployment: String,
    port: u16,
    target_address: String,
    target_port: u16,
    created_at: String,
}

fn local_app_data() -> PathBuf {
    std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir())
}

fn sidecar_path() -> PathBuf {
    local_app_data().join("BeeCodeAI").join("sharing.json")
}

fn read_record() -> Option<SharingRecord> {
    let text = std::fs::read_to_string(sidecar_path()).ok()?;
    serde_json::from_str(&text).ok()
}

fn write_record(record: &SharingRecord) -> Result<(), String> {
    let path = sidecar_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let text = serde_json::to_string_pretty(record).map_err(|error| error.to_string())?;
    std::fs::write(&path, text).map_err(|error| error.to_string())
}

fn remove_record() {
    let _ = std::fs::remove_file(sidecar_path());
}

fn deployment() -> String {
    crate::host::paths::deployment().unwrap_or_else(|_| "prod".to_owned())
}

fn rule_name(deployment: &str, port: u16) -> String {
    format!("{RULE_PREFIX}{deployment}-{port}")
}

fn run_hidden(program: &str, args: &[&str]) -> Result<String, String> {
    let mut command = crate::platform::hidden_command(std::ffi::OsStr::new(program));
    command.args(args);
    let output = command
        .output()
        .map_err(|error| format!("执行 {program} 失败：{error}"))?;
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

fn run_powershell(script: &str) -> Result<String, String> {
    run_hidden(
        "powershell.exe",
        &["-NoProfile", "-NonInteractive", "-Command", script],
    )
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ListenEntry {
    #[serde(default)]
    local_address: String,
    #[serde(default)]
    owning_process: u32,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct FirewallEntry {
    #[serde(default)]
    display_name: String,
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    action: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Facts {
    #[serde(default)]
    portproxy: String,
    #[serde(default)]
    listen: Vec<ListenEntry>,
    #[serde(default)]
    listen_services: Vec<String>,
    #[serde(default)]
    allow: Vec<FirewallEntry>,
    #[serde(default)]
    blocked: bool,
    #[serde(default)]
    iphlpsvc: String,
}

/// 一次 PowerShell 取齐所有非提权可读的事实（对象化输出，不受代码页影响）。
fn query_facts(port: u16) -> Result<Facts, String> {
    let exe_path = std::env::current_exe()
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_default();
    let script = format!(
        "$ErrorActionPreference='SilentlyContinue'; \
$p={port}; \
$pp=(netsh interface portproxy show v4tov4) -join [char]10; \
$listen=@(Get-NetTCPConnection -LocalPort $p -State Listen | Select-Object LocalAddress,OwningProcess); \
$svc=@(); foreach ($l in $listen) {{ $s=Get-CimInstance Win32_Service -Filter ('ProcessId=' + $l.OwningProcess); if ($s) {{ $svc += $s.Name }} }}; \
$allow=@(Get-NetFirewallRule -DisplayName '{RULE_PREFIX}*' | Select-Object DisplayName,@{{n='Enabled';e={{[bool]$_.Enabled}}}},@{{n='Action';e={{[string]$_.Action}}}}); \
$blocked=((@(Get-NetFirewallApplicationFilter -Program '{exe_path}' | Get-NetFirewallRule | Where-Object {{ $_.Direction -eq 'Inbound' -and $_.Action -eq 'Block' -and $_.Enabled -eq 'True' }})).Count -gt 0); \
$ip=(Get-Service iphlpsvc).Status; \
[pscustomobject]@{{portproxy=$pp; listen=$listen; listenServices=$svc; allow=$allow; blocked=$blocked; iphlpsvc=[string]$ip}} | ConvertTo-Json -Depth 5 -Compress"
    );
    let text = run_powershell(&script)?;
    serde_json::from_str(&text).map_err(|error| format!("解析共享状态失败：{error}"))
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

fn loopback_reachable(port: u16) -> bool {
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    std::net::TcpStream::connect_timeout(&address, Duration::from_secs(2)).is_ok()
}

fn contains_mapping(portproxy: &str, port: u16) -> bool {
    let needle = format!("0.0.0.0");
    let target = format!("127.0.0.1");
    portproxy.lines().any(|line| {
        let fields: Vec<&str> = line.split_whitespace().collect();
        fields.len() >= 4
            && fields[0] == needle
            && fields[1] == port.to_string()
            && fields[2] == target
            && fields[3] == port.to_string()
    })
}

#[cfg(windows)]
fn read_status() -> SharingStatus {
    let record = read_record();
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
    let facts = match query_facts(port) {
        Ok(facts) => facts,
        Err(error) => {
            status.error = Some(error);
            status.visible = record.is_some() || status.server_present;
            return status;
        }
    };
    let mapping = contains_mapping(&facts.portproxy, port);
    let listener_is_iphlpsvc = !facts.listen.is_empty()
        && facts
            .listen_services
            .iter()
            .any(|name| name.eq_ignore_ascii_case("iphlpsvc"));
    let expected = rule_name(
        &record
            .as_ref()
            .map(|item| item.deployment.clone())
            .unwrap_or_else(deployment),
        port,
    );
    status.firewall_allowed = facts.allow.iter().any(|rule| {
        rule.display_name == expected && rule.enabled && rule.action.eq_ignore_ascii_case("allow")
    });
    status.blocked_by_rule = facts.blocked;
    status.iphlpsvc_running = facts.iphlpsvc.eq_ignore_ascii_case("Running");
    status.port_owner = facts.listen_services.first().cloned().or_else(|| {
        facts
            .listen
            .first()
            .map(|entry| entry.owning_process.to_string())
    });
    // 端口被别的程序占着时 portproxy add 会静默成功，所以「监听归属 iphlpsvc」是必要条件。
    status.enabled = mapping && listener_is_iphlpsvc && status.firewall_allowed;
    status.visible = record.is_some() || status.enabled || status.server_present;
    if record.is_some() && !status.iphlpsvc_running {
        status.error = Some("系统转发服务（IP Helper）没有运行".to_owned());
    }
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

pub fn enable() -> Result<SharingStatus, String> {
    let port = DEFAULT_PORT;
    run_elevated(&[
        "--sharing-enable".to_owned(),
        "--port".to_owned(),
        port.to_string(),
        "--deployment".to_owned(),
        deployment(),
    ])
}

pub fn disable() -> Result<SharingStatus, String> {
    let port = read_record().map(|item| item.port).unwrap_or(DEFAULT_PORT);
    disable_for(port, &deployment())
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
    // wslrelay 就绑不上环回，转发会指向空气。
    if !loopback_reachable(port) {
        return Err((
            "ServerNotRunning".to_owned(),
            "服务端没有在本机运行，先启动服务端再开启共享".to_owned(),
        ));
    }
    let add_proxy = run_hidden(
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
    );
    if let Err(error) = add_proxy {
        return Err(("Unexpected".to_owned(), error));
    }
    let add_rule = run_hidden(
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
    );
    if let Err(error) = add_rule {
        let _ = run_hidden(
            "netsh",
            &[
                "interface",
                "portproxy",
                "delete",
                "v4tov4",
                "listenaddress=0.0.0.0",
                &format!("listenport={port}"),
            ],
        );
        return Err(("FirewallDenied".to_owned(), error));
    }
    let record = SharingRecord {
        deployment: deployment.to_owned(),
        port,
        target_address: "127.0.0.1".to_owned(),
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
        let _ = run_hidden(
            "netsh",
            &[
                "interface",
                "portproxy",
                "delete",
                "v4tov4",
                "listenaddress=0.0.0.0",
                &format!("listenport={port}"),
            ],
        );
        return Err(("Unexpected".to_owned(), error));
    }
    // 端口被其它程序占用时 portproxy add 会静默成功：用监听归属兜住。
    // 监听不是立刻出现的，最多等 5 秒再判失败。
    let mut owner_is_iphlpsvc = false;
    let mut owner = "未知程序".to_owned();
    for _ in 0..20 {
        let facts = query_facts(port).map_err(|error| ("Unexpected".to_owned(), error))?;
        // 端口过滤已保证这里只看本端口；转发监听由 iphlpsvc（svchost）持有。
        // 不写死监听地址：不同系统上可能是 0.0.0.0 或 ::。
        owner_is_iphlpsvc = !facts.listen.is_empty()
            && facts
                .listen_services
                .iter()
                .any(|value| value.eq_ignore_ascii_case("iphlpsvc"));
        if owner_is_iphlpsvc {
            break;
        }
        owner = format!(
            "{}(listen={} svc={} map={})",
            facts
                .listen_services
                .first()
                .cloned()
                .unwrap_or_else(|| "未知程序".to_owned()),
            facts.listen.len(),
            facts.listen_services.join(","),
            contains_mapping(&facts.portproxy, port)
        );
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
    if !owner_is_iphlpsvc {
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
        let _ = run_hidden(
            "netsh",
            &[
                "interface",
                "portproxy",
                "delete",
                "v4tov4",
                "listenaddress=0.0.0.0",
                &format!("listenport={port}"),
            ],
        );
        remove_record();
        return Err((
            "PortInUse".to_owned(),
            format!("端口 {port} 被 {owner} 占用"),
        ));
    }
    Ok(())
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
    let _ = run_hidden(
        "netsh",
        &[
            "interface",
            "portproxy",
            "delete",
            "v4tov4",
            "listenaddress=0.0.0.0",
            &format!("listenport={port}"),
        ],
    );
    remove_record();
    Ok(())
}

#[cfg(not(windows))]
pub fn helper_disable(_port: u16, _deployment: &str) -> Result<(), (String, String)> {
    Ok(())
}

#[cfg(windows)]
pub fn helper_start_iphlpsvc() -> Result<(), (String, String)> {
    let _ = run_hidden("sc", &["start", "iphlpsvc"]);
    let status = run_hidden("sc", &["query", "iphlpsvc"]).unwrap_or_default();
    if status.contains("RUNNING") {
        Ok(())
    } else {
        Err((
            "IpHelperStopped".to_owned(),
            "IP Helper 服务没有启动成功，请在服务里手动启动".to_owned(),
        ))
    }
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
    // 侧车可能已经丢了但规则还在：没有记录时按默认端口兜底清理。
    let (port, deployment_name) = match read_record() {
        Some(record) => (record.port, record.deployment),
        None => (DEFAULT_PORT, deployment()),
    };
    let manual = format!(
        "netsh advfirewall firewall delete rule name={} ; netsh interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport={}",
        rule_name(&deployment_name, port),
        port
    );
    disable_for(port, &deployment_name)
        .map(|_| ())
        .map_err(|error| format!("{error}；可手动清理：{manual}"))
}

#[cfg(not(windows))]
pub fn purge_elevated() -> Result<(), String> {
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
        // 卸载清理：与 uninstall_hook 调用的是同一个 purge_elevated。
        "purge" => purge_elevated().map_err(|error| ("Unexpected".to_owned(), error)),
        _ => Err(("Unexpected".to_owned(), "未知的共享子命令".to_owned())),
    };
    match outcome {
        Ok(()) => write_result(&result_file, true, None, None),
        Err((code, message)) => write_result(&result_file, false, Some(&code), Some(&message)),
    }
}

#[cfg(not(windows))]
pub fn run_helper(_args: &[String]) {}
