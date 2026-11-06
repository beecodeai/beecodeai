//! BeeCodeAI Windows native host —— 平台无关的 sync 协议与状态机。
//!
//! 本 crate 只包含纯逻辑（URL/JSON 解析、健康门禁、recover 状态机、Task 定义比较），
//! 不依赖 Windows API / Tauri，可在任意平台 `cargo test`。Windows 专属的 HTTP 传输、
//! Job 进程树、文件替换等在 `beecodeai-desktop` 的 `windows_desktop` 模块内实现。

use serde::{Deserialize, Serialize};

/// 后健康门禁默认参数（与 T6 host-upgrade.ts 对齐）。
pub const HEALTH_STABLE_MS: u64 = 30_000;
pub const HEALTH_TIMEOUT_MS: u64 = 60_000;

/// desktop/sync 端点路径（§4.4）。
pub const DESKTOP_SYNC_PATH: &str = "/api/daemon/desktop/sync";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProtocolError {
    pub code: String,
    pub message: String,
}

impl ProtocolError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_owned(),
            message: message.into(),
        }
    }
}

impl std::fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ProtocolError {}

// ─── 连接事实（%USERPROFILE%\.beecodeai-<代号>\daemon-config.json） ─────────────

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopConnection {
    pub server_url: String,
    pub computer_id: u64,
    pub computer_token: String,
}

/// 解析用户 daemon-config.json；字段集合与取值严格对齐 TS config-contract（A4）。
pub fn parse_computer_config(text: &str) -> Result<DesktopConnection, ProtocolError> {
    let value: serde_json::Value = serde_json::from_str(text)
        .map_err(|e| ProtocolError::new("InvalidConfig", e.to_string()))?;
    parse_computer_config_value(&value)
}

/// 与 TS `parseComputerConfig` 等价的三字段校验：恰好 {serverUrl, computerId, computerToken}。
///
/// root 副本是 5 字段；调用方必须先提取这三个字段的子集再调用本函数，不能把 5 字段
/// JSON 直接传入——多余字段会被本函数拒绝，而不是静默忽略 deployment/dataRoot。
pub fn parse_computer_config_value(
    value: &serde_json::Value,
) -> Result<DesktopConnection, ProtocolError> {
    let record = value
        .as_object()
        .ok_or_else(|| ProtocolError::new("InvalidConfig", "daemon config must be an object"))?;
    let allowed = ["serverUrl", "computerId", "computerToken"];
    if let Some(unknown) = record.keys().find(|key| !allowed.contains(&key.as_str())) {
        return Err(ProtocolError::new(
            "InvalidConfig",
            format!("daemon config has an unknown field: {unknown}"),
        ));
    }
    if record.len() != allowed.len() {
        return Err(ProtocolError::new(
            "InvalidConfig",
            "daemon config requires computerId, serverUrl and computerToken",
        ));
    }
    let computer_id = record
        .get("computerId")
        .and_then(serde_json::Value::as_u64)
        .filter(|id| *id > 0 && *id <= 9_007_199_254_740_991)
        .ok_or_else(|| {
            ProtocolError::new(
                "InvalidConfig",
                "daemon config computerId must be a positive safe integer",
            )
        })?;
    let server_url = record
        .get("serverUrl")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| ProtocolError::new("InvalidConfig", "daemon config has no serverUrl"))?;
    let origin = parse_origin(server_url).ok_or_else(|| {
        ProtocolError::new(
            "InvalidConfig",
            "daemon config serverUrl must be an HTTP(S) origin URL",
        )
    })?;
    let computer_token = record
        .get("computerToken")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| ProtocolError::new("InvalidConfig", "daemon config has no computerToken"))?;
    validate_computer_token(computer_token, computer_id)?;
    Ok(DesktopConnection {
        server_url: origin,
        computer_id,
        computer_token: computer_token.to_owned(),
    })
}

/// computerToken 契约：`<computerId>.<43 位 Base64URL>` 且前缀等于 computerId。
fn validate_computer_token(token: &str, computer_id: u64) -> Result<(), ProtocolError> {
    let invalid = || {
        ProtocolError::new(
            "InvalidConfig",
            "daemon config computerToken must be computerId followed by 43 Base64URL characters",
        )
    };
    let (prefix, suffix) = token.split_once('.').ok_or_else(invalid)?;
    if prefix.is_empty()
        || prefix.starts_with('0')
        || !prefix.bytes().all(|byte| byte.is_ascii_digit())
        || suffix.len() != 43
        || !suffix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return Err(invalid());
    }
    let prefix_id = prefix.parse::<u64>().map_err(|_| invalid())?;
    if prefix_id != computer_id {
        return Err(ProtocolError::new(
            "InvalidConfig",
            "daemon config computerToken must encode the same computerId",
        ));
    }
    Ok(())
}

// ─── 极简 URL 处理（避免为纯逻辑引入 url crate） ───────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedUrl {
    pub scheme: String,
    pub host: String,
    pub port: Option<u16>,
}

impl ParsedUrl {
    /// 归一 origin：默认端口（http 80 / https 443）不输出，与 TS URL.origin 一致。
    pub fn origin(&self) -> String {
        let default_port = (self.scheme == "http" && self.port == Some(80))
            || (self.scheme == "https" && self.port == Some(443));
        match self.port {
            Some(port) if !default_port => format!("{}://{}:{}", self.scheme, self.host, port),
            _ => format!("{}://{}", self.scheme, self.host),
        }
    }
}

/// 解析 scheme://host[:port]/...；只要求提取 origin（path/query 忽略）。
pub fn parse_url(value: &str) -> Option<ParsedUrl> {
    let (scheme, rest) = value.split_once("://")?;
    if scheme.is_empty() {
        return None;
    }
    let scheme = scheme.to_ascii_lowercase();
    if !scheme
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '-' || c == '.')
    {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next()?;
    if authority.is_empty() {
        return None;
    }
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) if !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()) => {
            (host, Some(port.parse::<u16>().ok()?))
        }
        _ => (authority, None),
    };
    if host.is_empty() {
        return None;
    }
    Some(ParsedUrl {
        scheme,
        host: host.to_ascii_lowercase(),
        port,
    })
}

/// 解析并归一 HTTP(S) origin：拒绝 userinfo / query / fragment / 非根路径，默认端口归一。
///
/// 与 TS new URL(serverUrl) + origin-only 校验等价；parse_url 本身会忽略 path/query，
/// 所以这里额外检查原始串的形态。
pub fn parse_origin(value: &str) -> Option<String> {
    let parsed = parse_url(value)?;
    if parsed.scheme != "http" && parsed.scheme != "https" {
        return None;
    }
    let (_, rest) = value.split_once("://")?;
    let (authority, tail) = match rest.find(|c| c == '/' || c == '?' || c == '#') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, ""),
    };
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    if !tail.is_empty() && tail != "/" {
        return None;
    }
    Some(parsed.origin())
}

/// desktop/sync 请求 URL：固定绝对路径，与 T5 的 `new URL(DESKTOP_SYNC_PATH, serverUrl)` 对齐。
pub fn sync_endpoint(server_url: &str) -> Result<String, ProtocolError> {
    let url = parse_url(server_url)
        .ok_or_else(|| ProtocolError::new("InvalidServerUrl", "serverUrl is not a valid URL"))?;
    Ok(format!("{}{}", url.origin(), DESKTOP_SYNC_PATH))
}

/// 解析安装计划里的相对路径；非同源/非法 URL 一律合同错误（A2、§4.4 规则 5）。
pub fn resolve_same_origin(server_url: &str, path: &str) -> Result<String, ProtocolError> {
    let server = parse_url(server_url)
        .ok_or_else(|| ProtocolError::new("InvalidServerUrl", "serverUrl is not a valid URL"))?;
    // 三种形态：绝对 URL / 以 / 开头的绝对路径 / 相对路径；都归一到可解析的绝对 URL。
    let absolute = if parse_url(path).is_some() {
        path.to_owned()
    } else if path.starts_with('/') {
        format!("{}{}", server.origin(), path)
    } else {
        let base = server_url.split(['?', '#']).next().unwrap_or(server_url);
        let base = match base.rsplit_once('/') {
            Some((prefix, _)) if !prefix.ends_with("://") => prefix,
            _ => base,
        };
        format!("{base}/{path}")
    };
    let resolved = parse_url(&absolute)
        .ok_or_else(|| ProtocolError::new("InvalidPlanPath", "install path is not a URL"))?;
    if resolved.origin() != server.origin() {
        return Err(ProtocolError::new(
            "CrossOriginPlan",
            "install path is not same-origin with the Server",
        ));
    }
    if resolved.scheme != "http" && resolved.scheme != "https" {
        return Err(ProtocolError::new(
            "UnsupportedPlanProtocol",
            "install path has an unsupported protocol",
        ));
    }
    Ok(absolute)
}

// ─── desktop/sync 请求/响应 ───────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncStatus {
    Ok,
    Failed,
}

impl SyncStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            SyncStatus::Ok => "ok",
            SyncStatus::Failed => "failed",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DesktopSyncRequest {
    #[serde(rename = "installedBuildId")]
    pub installed_build_id: Option<String>,
    pub status: String,
    #[serde(rename = "lastError", skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

impl DesktopSyncRequest {
    pub fn new(
        installed_build_id: Option<String>,
        status: SyncStatus,
        last_error: Option<String>,
    ) -> Self {
        Self {
            installed_build_id,
            status: status.as_str().to_owned(),
            last_error,
        }
    }

    pub fn to_body(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| "{}".to_owned())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallPlan {
    pub build_id: String,
    pub path: String,
    pub url: String,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SyncOutcome {
    None,
    Install(InstallPlan),
}

/// 解析 desktop/sync 成功响应；严格按合同，非法/跨域/未知 action 一律合同错误。
pub fn parse_sync_response(body: &[u8], server_url: &str) -> Result<SyncOutcome, ProtocolError> {
    let value: serde_json::Value = serde_json::from_slice(body)
        .map_err(|e| ProtocolError::new("InvalidEndpointResponse", e.to_string()))?;
    let record = value.as_object().ok_or_else(|| {
        ProtocolError::new(
            "InvalidEndpointResponse",
            "desktop/sync response is not an object",
        )
    })?;
    let action = record
        .get("action")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| {
            ProtocolError::new(
                "InvalidEndpointResponse",
                "desktop/sync response has no action",
            )
        })?;
    match action {
        "none" => Ok(SyncOutcome::None),
        "install" => {
            let build_id = non_empty(record, "buildId")?;
            let path = non_empty(record, "path")?;
            let sha256 = non_empty(record, "sha256")?;
            if sha256.len() != 64 || !sha256.chars().all(|c| c.is_ascii_hexdigit()) {
                return Err(ProtocolError::new(
                    "InvalidEndpointResponse",
                    "desktop/sync install action has an invalid sha256",
                ));
            }
            let url = resolve_same_origin(server_url, &path)?;
            Ok(SyncOutcome::Install(InstallPlan {
                build_id,
                path,
                url,
                sha256: sha256.to_ascii_lowercase(),
            }))
        }
        other => Err(ProtocolError::new(
            "InvalidEndpointResponse",
            format!("desktop/sync response has an unknown action: {other}"),
        )),
    }
}

fn non_empty(
    record: &serde_json::Map<String, serde_json::Value>,
    key: &str,
) -> Result<String, ProtocolError> {
    record
        .get(key)
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| {
            ProtocolError::new(
                "InvalidEndpointResponse",
                format!("desktop/sync install action is missing {key}"),
            )
        })
}

// ─── 本机状态探测（installedBuildId / 健康门禁） ──────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeState {
    pub port: u16,
    pub instance_id: String,
    /// daemon 进程 pid；旧版本运行时文件可能没有，缺失时为 None。
    pub pid: Option<u32>,
}

pub fn parse_runtime_state(text: &str) -> Result<RuntimeState, ProtocolError> {
    let value: serde_json::Value = serde_json::from_str(text)
        .map_err(|e| ProtocolError::new("InvalidRuntimeState", e.to_string()))?;
    let record = value.as_object().ok_or_else(|| {
        ProtocolError::new("InvalidRuntimeState", "runtime state must be an object")
    })?;
    let port = record
        .get("port")
        .and_then(serde_json::Value::as_u64)
        .filter(|port| (1..=65535).contains(port))
        .ok_or_else(|| {
            ProtocolError::new("InvalidRuntimeState", "runtime state has no valid port")
        })?;
    let instance_id = record
        .get("instanceId")
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            ProtocolError::new("InvalidRuntimeState", "runtime state has no instanceId")
        })?;
    let pid = record
        .get("pid")
        .and_then(serde_json::Value::as_u64)
        .filter(|pid| *pid > 0 && *pid <= u32::MAX as u64)
        .map(|pid| pid as u32);
    Ok(RuntimeState {
        port: port as u16,
        instance_id: instance_id.to_owned(),
        pid,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalDaemonStatus {
    pub status: String,
    pub instance_id: Option<String>,
    pub build_id: Option<String>,
    pub register_state: Option<String>,
}

pub fn parse_local_status(body: &[u8]) -> Result<LocalDaemonStatus, ProtocolError> {
    let value: serde_json::Value = serde_json::from_slice(body)
        .map_err(|e| ProtocolError::new("InvalidDaemonStatus", e.to_string()))?;
    let record = value.as_object().ok_or_else(|| {
        ProtocolError::new("InvalidDaemonStatus", "daemon status is not an object")
    })?;
    let status = record
        .get("status")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let register_state = record
        .get("computerControl")
        .and_then(|value| value.get("register"))
        .and_then(|value| value.get("state"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    Ok(LocalDaemonStatus {
        status,
        instance_id: record
            .get("instanceId")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned),
        build_id: record
            .get("buildId")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned),
        register_state,
    })
}

/// installedBuildId 判定（A3）：status=ok + instanceId 与 runtime state 一致 + buildId + register 收敛。
pub fn healthy_build_id(status: &LocalDaemonStatus, runtime: &RuntimeState) -> Option<String> {
    if status.status != "ok" {
        return None;
    }
    if status.instance_id.as_deref() != Some(runtime.instance_id.as_str()) {
        return None;
    }
    let build_id = status.build_id.clone()?;
    if status.register_state.as_deref() != Some("registered") {
        return None;
    }
    Some(build_id)
}

// ─── 后健康门禁（连续稳定） ──────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HealthGate {
    Pending,
    Passed,
    TimedOut,
}

/// 连续健康门禁状态机：首次健康后必须连续命中 stable_ms（不是单次命中）。
#[derive(Debug, Clone)]
pub struct StableHealth {
    started_at: u64,
    hard_deadline: u64,
    stable_since: Option<u64>,
    stable_ms: u64,
}

impl StableHealth {
    pub fn new(now: u64, stable_ms: u64, timeout_ms: u64) -> Self {
        Self {
            started_at: now,
            hard_deadline: now + timeout_ms + stable_ms,
            stable_since: None,
            stable_ms,
        }
    }

    pub fn observe(&mut self, now: u64, healthy: bool) -> HealthGate {
        if healthy {
            let since = *self.stable_since.get_or_insert(now);
            if now.saturating_sub(since) >= self.stable_ms {
                return HealthGate::Passed;
            }
        } else {
            self.stable_since = None;
        }
        if now >= self.hard_deadline {
            return HealthGate::TimedOut;
        }
        HealthGate::Pending
    }

    pub fn started_at(&self) -> u64 {
        self.started_at
    }
}

// ─── recover 状态机（.bak 是唯一未提交升级载体） ─────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RecoveryDecision {
    /// 无 .bak：按实际健康状态上报，不臆造回滚。
    NoPendingUpgrade,
    /// 有 .bak 且健康：上次升级其实已完成，删除 .bak 提交。
    CommitStaleBackup,
    /// 有 .bak 且不健康：回滚并报 failed。
    RollbackPendingUpgrade,
}

pub fn decide_recovery(backup_present: bool, healthy: bool) -> RecoveryDecision {
    match (backup_present, healthy) {
        (false, _) => RecoveryDecision::NoPendingUpgrade,
        (true, true) => RecoveryDecision::CommitStaleBackup,
        (true, false) => RecoveryDecision::RollbackPendingUpgrade,
    }
}

/// 启动时需清理的崩溃残留：`.beecodeai-upgrade-*` 下载/解压临时项。
pub fn is_stale_upgrade_entry(name: &str) -> bool {
    name.starts_with(".beecodeai-upgrade-")
}

// ─── 包内 daemon 自愈判定（Host 启动时用包内版本对齐稳定目录） ────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackageDaemonDecision {
    /// 包内 buildId 与稳定目录不同：替换成包内版本（升级、降级都覆盖）。
    Refresh,
    /// 两侧 buildId 相同。
    Aligned,
    /// 任一侧缺失或不是 release buildId（开发构建/损坏）：不动。
    Unreadable,
}

impl PackageDaemonDecision {
    pub fn as_str(self) -> &'static str {
        match self {
            PackageDaemonDecision::Refresh => "refresh",
            PackageDaemonDecision::Aligned => "aligned",
            PackageDaemonDecision::Unreadable => "unreadable",
        }
    }
}

/// 包内 daemon 是默认真源：与稳定目录 buildId 不同就对齐（升级、降级都覆盖）。
/// 已对齐或任一侧读不出 release buildId 时不动。
pub fn decide_package_daemon_refresh(
    package_build_id: Option<&str>,
    installed_build_id: Option<&str>,
) -> PackageDaemonDecision {
    if let (Some(package), Some(installed)) = (package_build_id, installed_build_id) {
        if package == installed {
            return PackageDaemonDecision::Aligned;
        }
        if is_release_build_id(package) && is_release_build_id(installed) {
            return PackageDaemonDecision::Refresh;
        }
    }
    PackageDaemonDecision::Unreadable
}

/// release buildId 形如 `<14 位时间>-<12 位 hex>`；开发构建/格式不认识返回 false。
fn is_release_build_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 27
        && bytes[14] == b'-'
        && bytes[..14].iter().all(u8::is_ascii_digit)
        && bytes[15..].iter().all(u8::is_ascii_hexdigit)
}

// ─── daemon inspect 服务定义 ─────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskDefinition {
    pub task_name: String,
    pub desktop_executable_path: String,
    pub arguments: String,
    pub working_directory: String,
    pub run_level: String,
    pub stop_on_idle_end: bool,
    pub logon_type: String,
    pub trigger_at_logon: bool,
    pub start_when_available: bool,
    pub allow_start_if_on_batteries: bool,
    pub dont_stop_if_going_on_batteries: bool,
    pub execution_time_limit_zero: bool,
    pub restart_count: i64,
    pub restart_interval_minutes: i64,
    /// 周期触发（TimeTrigger + Repetition）的分钟间隔；0 表示不启用。
    pub repetition_interval_minutes: i64,
    pub description: String,
    pub user_id: String,
    pub trigger_user_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceInspection {
    pub kind: String,
    pub name: String,
    pub path: String,
    pub content: String,
    pub task_definition: Option<TaskDefinition>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InspectResult {
    pub build_id: String,
    pub service: ServiceInspection,
}

pub fn parse_inspect(body: &[u8]) -> Result<InspectResult, ProtocolError> {
    let value: serde_json::Value = serde_json::from_slice(body)
        .map_err(|e| ProtocolError::new("InvalidInspectResult", e.to_string()))?;
    let record = value.as_object().ok_or_else(|| {
        ProtocolError::new("InvalidInspectResult", "inspect output is not an object")
    })?;
    let build_id = record
        .get("buildId")
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| ProtocolError::new("InvalidInspectResult", "inspect output has no buildId"))?
        .to_owned();
    let service = record
        .get("service")
        .and_then(serde_json::Value::as_object)
        .ok_or_else(|| {
            ProtocolError::new("InvalidInspectResult", "inspect output has no service")
        })?;
    let field = |key: &str| -> Result<String, ProtocolError> {
        service
            .get(key)
            .and_then(serde_json::Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| {
                ProtocolError::new(
                    "InvalidInspectResult",
                    format!("inspect service.{key} must be a non-empty string"),
                )
            })
    };
    let task_definition = service
        .get("definition")
        .and_then(serde_json::Value::as_object)
        .map(parse_definition_object);
    Ok(InspectResult {
        build_id,
        service: ServiceInspection {
            kind: field("kind")?,
            name: field("name")?,
            path: field("path")?,
            content: field("content")?,
            task_definition,
        },
    })
}

/// 按 BOM 自适应解码 `schtasks /Query /TN <n> /XML` 的原始输出。
/// 管道/重定向下 schtasks 输出 UTF-8（无 BOM）；桌面/PowerShell 场景可能是 UTF-16LE/BE（带 BOM）。
pub fn decode_scheduled_task_output(body: &[u8]) -> String {
    if body.len() >= 2 && body[0] == 0xFF && body[1] == 0xFE {
        let units = body[2..]
            .chunks_exact(2)
            .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
            .collect::<Vec<u16>>();
        return String::from_utf16_lossy(&units);
    }
    if body.len() >= 2 && body[0] == 0xFE && body[1] == 0xFF {
        let units = body[2..]
            .chunks_exact(2)
            .map(|chunk| u16::from_be_bytes([chunk[0], chunk[1]]))
            .collect::<Vec<u16>>();
        return String::from_utf16_lossy(&units);
    }
    let text = String::from_utf8_lossy(body);
    text.strip_prefix('\u{FEFF}').unwrap_or(&text).to_owned()
}

/// 解析 `schtasks /Query /TN <n> /XML` 的当前 Task 定义；无有效 `<Task>` 根
/// （任务不存在、退出码非零、乱码）返回 None。字段口径与 TS `parseWindowsTaskXml` 一致。
pub fn parse_task_definition(body: &[u8]) -> Result<Option<TaskDefinition>, ProtocolError> {
    let xml = decode_scheduled_task_output(body);
    if find_open_tag(&xml, "Task").is_none() {
        return Ok(None);
    }
    Ok(Some(parse_task_xml(&xml)))
}

/// 轻量解析 Task Scheduler XML（不引入 XML 依赖），镜像 TS `parseWindowsTaskXml`。
fn parse_task_xml(xml: &str) -> TaskDefinition {
    let settings = xml_section(xml, "Settings");
    let idle = xml_section(xml, "IdleSettings");
    let principal = xml_section(xml, "Principals");
    let logon_trigger = xml_section(xml, "LogonTrigger");
    let time_trigger = xml_section(xml, "TimeTrigger");
    let exec = xml_section(xml, "Exec");
    let restart = xml_section(xml, "RestartOnFailure");
    let repetition = time_trigger
        .as_deref()
        .and_then(|trigger| xml_section(trigger, "Repetition"));
    let uri = xml_value(Some(xml), "URI");
    TaskDefinition {
        task_name: uri.strip_prefix('\\').unwrap_or(&uri).to_owned(),
        desktop_executable_path: xml_value(exec.as_deref(), "Command"),
        arguments: xml_value(exec.as_deref(), "Arguments"),
        working_directory: xml_value(exec.as_deref(), "WorkingDirectory"),
        run_level: definition_run_level(&xml_value(principal.as_deref(), "RunLevel")),
        stop_on_idle_end: parse_xml_boolean(&xml_value(idle.as_deref(), "StopOnIdleEnd"), true),
        logon_type: definition_logon_type(&xml_value(principal.as_deref(), "LogonType")),
        trigger_at_logon: logon_trigger.is_some(),
        start_when_available: parse_xml_boolean(
            &xml_value(settings.as_deref(), "StartWhenAvailable"),
            false,
        ),
        allow_start_if_on_batteries: !parse_xml_boolean(
            &xml_value(settings.as_deref(), "DisallowStartIfOnBatteries"),
            true,
        ),
        dont_stop_if_going_on_batteries: !parse_xml_boolean(
            &xml_value(settings.as_deref(), "StopIfGoingOnBatteries"),
            true,
        ),
        execution_time_limit_zero: xml_value(settings.as_deref(), "ExecutionTimeLimit")
            .eq_ignore_ascii_case("PT0S"),
        restart_count: xml_value(restart.as_deref(), "Count")
            .parse::<i64>()
            .unwrap_or(0),
        restart_interval_minutes: interval_minutes_from_xml(&xml_value(
            restart.as_deref(),
            "Interval",
        )),
        repetition_interval_minutes: repetition.as_deref().map_or(0, |repetition| {
            interval_minutes_from_xml(&xml_value(Some(repetition), "Interval"))
        }),
        description: xml_value(Some(xml), "Description"),
        user_id: xml_value(principal.as_deref(), "UserId"),
        trigger_user_id: xml_value(logon_trigger.as_deref(), "UserId"),
    }
}

/// 定位 `<tag>` / `<tag ...>`，返回 (开标签起点, 开标签结束后的字节位置)。
fn find_open_tag(xml: &str, tag: &str) -> Option<(usize, usize)> {
    let lower = xml.to_ascii_lowercase();
    let open = format!("<{}", tag.to_ascii_lowercase());
    let mut from = 0;
    while let Some(relative) = lower[from..].find(&open) {
        let start = from + relative;
        let after = start + open.len();
        let boundary = lower.as_bytes().get(after).copied();
        if matches!(
            boundary,
            Some(b'>') | Some(b' ') | Some(b'\t') | Some(b'\r') | Some(b'\n')
        ) {
            let end = start + lower[start..].find('>')? + 1;
            return Some((start, end));
        }
        from = after;
    }
    None
}

fn xml_section(xml: &str, tag: &str) -> Option<String> {
    let (_, open_end) = find_open_tag(xml, tag)?;
    let close = format!("</{}>", tag.to_ascii_lowercase());
    let lower = xml.to_ascii_lowercase();
    let relative = lower[open_end..].find(&close)?;
    Some(xml[open_end..open_end + relative].to_owned())
}

fn xml_value(source: Option<&str>, tag: &str) -> String {
    source
        .and_then(|xml| xml_section(xml, tag))
        .map(|value| decode_xml_entities(value.trim()))
        .unwrap_or_default()
}

fn decode_xml_entities(value: &str) -> String {
    value
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

fn parse_xml_boolean(value: &str, fallback: bool) -> bool {
    if value.is_empty() {
        return fallback;
    }
    value.eq_ignore_ascii_case("true")
}

fn interval_minutes_from_xml(value: &str) -> i64 {
    let upper = value.to_ascii_uppercase();
    let Some(start) = upper.find("PT") else {
        return 0;
    };
    let rest = &upper[start + 2..];
    number_before_unit(rest, 'H').unwrap_or(0) * 60 + number_before_unit(rest, 'M').unwrap_or(0)
}

fn number_before_unit(value: &str, unit: char) -> Option<i64> {
    let index = value.find(unit)?;
    let digits: String = value[..index]
        .chars()
        .rev()
        .take_while(|character| character.is_ascii_digit())
        .collect::<Vec<char>>()
        .into_iter()
        .rev()
        .collect();
    if digits.is_empty() {
        None
    } else {
        digits.parse().ok()
    }
}

fn definition_run_level(value: &str) -> String {
    if value.eq_ignore_ascii_case("leastprivilege") {
        "Limited".to_owned()
    } else if value.eq_ignore_ascii_case("highestavailable") {
        "Highest".to_owned()
    } else {
        value.to_owned()
    }
}

fn definition_logon_type(value: &str) -> String {
    if value.eq_ignore_ascii_case("interactivetoken") {
        "Interactive".to_owned()
    } else if value.eq_ignore_ascii_case("password") {
        "Password".to_owned()
    } else if value.eq_ignore_ascii_case("s4u") {
        "S4U".to_owned()
    } else if value.eq_ignore_ascii_case("serviceaccount") {
        "ServiceAccount".to_owned()
    } else {
        value.to_owned()
    }
}

/// 从 JSON 对象解析结构化 Task 定义；字段缺失一律取默认值（比较时自然判为不一致，保守重注册）。
fn parse_definition_object(record: &serde_json::Map<String, serde_json::Value>) -> TaskDefinition {
    let text = |key: &str| -> String {
        record
            .get(key)
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_owned()
    };
    let boolean = |key: &str| -> bool {
        record
            .get(key)
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false)
    };
    let number = |key: &str| -> i64 {
        record
            .get(key)
            .and_then(serde_json::Value::as_i64)
            .unwrap_or_default()
    };
    TaskDefinition {
        task_name: text("taskName"),
        desktop_executable_path: text("desktopExecutablePath"),
        arguments: text("arguments"),
        working_directory: text("workingDirectory"),
        run_level: text("runLevel"),
        stop_on_idle_end: boolean("stopOnIdleEnd"),
        logon_type: text("logonType"),
        trigger_at_logon: boolean("triggerAtLogon"),
        start_when_available: boolean("startWhenAvailable"),
        allow_start_if_on_batteries: boolean("allowStartIfOnBatteries"),
        dont_stop_if_going_on_batteries: boolean("dontStopIfGoingOnBatteries"),
        execution_time_limit_zero: boolean("executionTimeLimitZero"),
        restart_count: number("restartCount"),
        restart_interval_minutes: number("restartIntervalMinutes"),
        repetition_interval_minutes: number("repetitionIntervalMinutes"),
        description: text("description"),
        user_id: text("userId"),
        trigger_user_id: text("triggerUserId"),
    }
}

fn normalize_windows_path(value: &str) -> String {
    value.replace('/', "\\").to_ascii_lowercase()
}

fn user_matches(current_user: &str, actual: &str) -> bool {
    if actual.is_empty() {
        return false;
    }
    let strip = |value: &str| {
        value
            .rsplit('\\')
            .next()
            .unwrap_or(value)
            .to_ascii_lowercase()
    };
    !current_user.is_empty() && strip(actual) == strip(current_user)
}

/// 「按需重注册」判据：覆盖生成器发出的全部字段；任一字段缺失/不一致即视为需要重注册。
/// userId/triggerUserId 由生成器用当前用户动态写入，故与当前进程用户比较。
pub fn same_task_definition(
    expected: &TaskDefinition,
    current: &TaskDefinition,
    current_user: &str,
) -> bool {
    normalize_windows_path(&expected.desktop_executable_path)
        == normalize_windows_path(&current.desktop_executable_path)
        && expected.arguments == current.arguments
        && normalize_windows_path(&expected.working_directory)
            == normalize_windows_path(&current.working_directory)
        && expected.run_level.eq_ignore_ascii_case(&current.run_level)
        && expected.stop_on_idle_end == current.stop_on_idle_end
        && expected
            .logon_type
            .eq_ignore_ascii_case(&current.logon_type)
        && expected.trigger_at_logon == current.trigger_at_logon
        && expected.start_when_available == current.start_when_available
        && expected.allow_start_if_on_batteries == current.allow_start_if_on_batteries
        && expected.dont_stop_if_going_on_batteries == current.dont_stop_if_going_on_batteries
        && expected.execution_time_limit_zero == current.execution_time_limit_zero
        && expected.restart_count == current.restart_count
        && expected.restart_interval_minutes == current.restart_interval_minutes
        && expected.repetition_interval_minutes == current.repetition_interval_minutes
        && expected.description == current.description
        && user_matches(current_user, &current.user_id)
        && user_matches(current_user, &current.trigger_user_id)
}

#[cfg(test)]
mod tests;
