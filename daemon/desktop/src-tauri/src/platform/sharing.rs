//! 局域网共享的状态模型。
//!
//! GUI（Windows）与 headless 构建的命令行共用这一份定义：headless 构建没有 `gui` 模块，
//! 但 `sharing status` 仍要返回同形的 JSON（`supported: false`），不能在别处再抄一份。

use serde::{Deserialize, Serialize};

/// 默认监听端口；与 WSL 转发、GUI 开关保持一致。
pub const DEFAULT_PORT: u16 = 9630;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum SharingState {
    /// 没有本部署的暴露规则（开关关）。
    #[default]
    Off,
    /// 四条件全成立：已配置。
    Ready,
    /// WSL 发行版被回收：服务端已随 WSL 停止，启动即可。
    WslStopped,
    /// 服务端正在启动（首次观察到环回不可达起的 30 秒窗口内）。
    Starting,
    /// 转发未就绪：规则占着 0.0.0.0 时 wslrelay 绑不上环回，重启服务端也修不好。
    RelayMissing,
    /// 映射缺失或不完整。
    RulesMissing,
    /// 映射在，但端口被别的程序占着（portproxy add 会静默成功）。
    PortTaken,
    /// 缺放行规则。
    FirewallMissing,
    /// 采集失败（含防火墙接口不可用）。
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SharingStatus {
    pub supported: bool,
    /// 有暴露规则或服务端已安装时可见。
    pub visible: bool,
    /// 开关状态：本部署有暴露规则（侧车记录或带代号的放行规则）。
    pub enabled: bool,
    /// 健康状态：决定界面说明文案。
    pub state: SharingState,
    pub listen_port: u16,
    pub lan_url: Option<String>,
    pub firewall_allowed: bool,
    pub blocked_by_rule: bool,
    pub iphlpsvc_running: bool,
    pub server_present: bool,
    pub error: Option<String>,
}

impl SharingStatus {
    /// 当前平台/构建不支持共享时的状态（`sharing status` 的唯一非 Windows 取值）。
    /// GUI 构建里由真实状态实现替代，因此可能未被引用。
    #[cfg_attr(all(windows, feature = "gui"), allow(dead_code))]
    pub fn unsupported() -> Self {
        Self {
            supported: false,
            listen_port: DEFAULT_PORT,
            ..Self::default()
        }
    }
}
