//! 局域网共享的纯逻辑：解析系统命令输出、判定共享状态。
//!
//! 这里刻意不碰 Windows API：命令执行、提权助手、侧车文件都在 `gui/sharing.rs`。
//! 分开是为了这些判定能在任意平台跑单测——两个部署互相误判这类场景，真机上造不出来。

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// 转发监听（portproxy）由 IP Helper 服务持有。
pub const PROXY_SERVICE: &str = "iphlpsvc";
/// portproxy 的监听地址；`[::]` 不算（v4tov4 只覆盖 v4）。
pub const PROXY_ADDRESS: &str = "0.0.0.0";
/// 转发目标：WSL 的 localhost 转发进程。`[::1]` 不算，那说明 v4 环回没绑上。
pub const RELAY_PROCESS: &str = "wslrelay";
pub const RELAY_ADDRESS: &str = "127.0.0.1";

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

/// 侧车记录：本部署建过哪些暴露规则（规则身份的另一半）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharingRecord {
    pub deployment: String,
    pub port: u16,
    pub target_address: String,
    pub target_port: u16,
    pub created_at: String,
}

/// 侧车文件路径：文件名带部署代号，同机两个部署各写各的、互不覆盖。
pub fn record_path(root: &Path, deployment: &str) -> PathBuf {
    root.join(format!("sharing-{deployment}.json"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Listener {
    pub address: String,
    pub pid: u32,
}

/// 解析 `netstat -ano`：只取 TCP + LISTENING 行，按端口过滤，留下地址与 PID。
/// 状态列与协议名都不本地化（实测中文系统也是 `LISTENING`）。
pub fn parse_netstat_listeners(text: &str, port: u16) -> Vec<Listener> {
    let mut listeners = Vec::new();
    for line in text.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() < 5 || fields[0] != "TCP" || fields[3] != "LISTENING" {
            continue;
        }
        let Some((address, local_port)) = fields[1].rsplit_once(':') else {
            continue;
        };
        if local_port.parse::<u16>() != Ok(port) {
            continue;
        }
        let Ok(pid) = fields[4].parse::<u32>() else {
            continue;
        };
        listeners.push(Listener {
            address: address.to_owned(),
            pid,
        });
    }
    listeners
}

/// 按 CSV 规则切一行：`tasklist /fo csv` 的字段都带引号，服务名里可能有逗号。
pub fn split_csv(line: &str) -> Vec<String> {
    let mut fields = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    for character in line.chars() {
        match character {
            '"' => quoted = !quoted,
            ',' if !quoted => fields.push(std::mem::take(&mut current)),
            _ => current.push(character),
        }
    }
    if !current.is_empty() || !fields.is_empty() {
        fields.push(current);
    }
    fields
}

/// 解析 `tasklist /svc /fi "PID eq <pid>" /fo csv /nh`：返回（进程名，服务名列表）。
///
/// 进程不存在时输出的是本地化提示（不是 CSV），这里返回 None。
pub fn parse_tasklist_services(text: &str) -> Option<(String, Option<String>)> {
    let line = text.lines().find(|line| line.starts_with('"'))?;
    let fields = split_csv(line);
    if fields.len() < 3 {
        return None;
    }
    let process = fields[0].trim().to_owned();
    let services = fields[2].trim();
    let services = if services.is_empty() || services.eq_ignore_ascii_case("N/A") {
        None
    } else {
        Some(services.to_owned())
    };
    Some((process, services))
}

/// 进程名是否就是 WSL 的 localhost 转发进程。
///
/// `tasklist` 给的是带扩展名的 `wslrelay.exe`；去扩展名后比较，否则「名字对不上就永远判不到」
/// （真机踩过：这条一旦不成立，界面会一直停在「服务端正在启动」）。
pub fn is_relay_process(process: &str) -> bool {
    let name = process.trim();
    let name = name
        .strip_suffix(".exe")
        .or_else(|| name.strip_suffix(".EXE"))
        .unwrap_or(name);
    name.eq_ignore_ascii_case(RELAY_PROCESS)
}

/// svchost 会同时承载多个服务（逗号列表），判「包含」而不是「等于」。
pub fn service_contains(services: Option<&str>, name: &str) -> bool {
    services
        .map(|value| {
            value
                .split(',')
                .any(|item| item.trim().eq_ignore_ascii_case(name))
        })
        .unwrap_or(false)
}

/// `wsl -l -v` 在 Windows 上是 UTF-16LE；个别环境是 UTF-8。
/// 按零字节占比判定，不做「先按 UTF-8 读再补救」那种猜法。
pub fn decode_wsl_list(bytes: &[u8]) -> String {
    if bytes.len() < 2 {
        return String::new();
    }
    let wide = bytes.len() / 2;
    let odd_zero = bytes
        .iter()
        .skip(1)
        .step_by(2)
        .filter(|byte| **byte == 0)
        .count();
    if odd_zero * 2 >= wide.max(1) {
        let units: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    }
}

/// 取默认发行版（行首 `*`）的名称与 STATE。不依赖表头：表头随语言变。
pub fn parse_wsl_default_line(text: &str) -> Option<(String, String)> {
    for line in text.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.first() != Some(&"*") || fields.len() < 3 {
            continue;
        }
        return Some((fields[1].to_owned(), fields[2].to_owned()));
    }
    None
}

/// 取默认发行版（行首 `*`）的 STATE。
pub fn parse_wsl_default_state(text: &str) -> Option<String> {
    parse_wsl_default_line(text).map(|(_, state)| state)
}

/// 开关状态：只有带部署身份的证据能归因。
///
/// portproxy 规则没有名字、只有端口，同机两个部署看到的都是 `0.0.0.0:9630`，
/// 拿它当「我开着」会让一个部署误关另一个部署的共享。所以只看侧车记录与
/// `BeeCodeAI-<deployment>-<port>` 放行规则。
pub fn enabled_from(record_present: bool, firewall_allowed: bool) -> bool {
    record_present || firewall_allowed
}

/// 判定输入：全部是已经采集到的事实。
#[derive(Debug, Clone, Copy, Default)]
pub struct Facts {
    pub enabled: bool,
    pub mapping: bool,
    pub proxy_owned_by_iphlpsvc: bool,
    pub relay_owned_by_wslrelay: bool,
    pub firewall_allowed: bool,
    pub iphlpsvc_running: bool,
    pub wsl_stopped: bool,
    pub starting: bool,
    pub collecting_failed: bool,
}

/// 判定顺序即用户看到的指引顺序，不能并列：
/// 采集失败排在最前——此时「有没有开着」本身读不到，说「未开启」会把开着的端口藏起来。
/// WSL 停着时若先判「映射缺失」，会让人去重建规则，而真实原因是被系统回收。
pub fn decide(facts: &Facts) -> SharingState {
    if facts.collecting_failed {
        return SharingState::Unknown;
    }
    if !facts.enabled {
        return SharingState::Off;
    }
    if facts.wsl_stopped {
        return SharingState::WslStopped;
    }
    if !facts.mapping {
        return SharingState::RulesMissing;
    }
    if !facts.proxy_owned_by_iphlpsvc {
        return if facts.iphlpsvc_running {
            SharingState::PortTaken
        } else {
            SharingState::RulesMissing
        };
    }
    if !facts.relay_owned_by_wslrelay {
        return if facts.starting {
            SharingState::Starting
        } else {
            SharingState::RelayMissing
        };
    }
    if !facts.firewall_allowed {
        return SharingState::FirewallMissing;
    }
    SharingState::Ready
}

#[cfg(test)]
mod tests {
    use super::*;

    /// win24-test 上的原始输出（共享开启时）。
    const NETSTAT: &str = "\
  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1728
  TCP    0.0.0.0:9630           0.0.0.0:0              LISTENING       4680
  TCP    127.0.0.1:9630         0.0.0.0:0              LISTENING       6780
  TCP    [::1]:9630             [::]:0                 LISTENING       6780
  TCP    [::]:9630              [::]:0                 LISTENING       4680
  TCP    192.0.2.24:49464    192.0.2.62:9630     ESTABLISHED     6108
  TCP    0.0.0.0:445            0.0.0.0:0              LISTENING       4
";

    #[test]
    fn netstat_picks_only_listening_on_port() {
        let listeners = parse_netstat_listeners(NETSTAT, 9630);
        let addresses: Vec<&str> = listeners.iter().map(|item| item.address.as_str()).collect();
        assert_eq!(addresses, vec!["0.0.0.0", "127.0.0.1", "[::1]", "[::]"]);
        // 转发监听归 iphlpsvc，转发目标是 wslrelay 的 127.0.0.1；[::1] 不参与判定。
        assert_eq!(
            listeners
                .iter()
                .find(|item| item.address == PROXY_ADDRESS)
                .map(|item| item.pid),
            Some(4680)
        );
        assert_eq!(
            listeners
                .iter()
                .find(|item| item.address == RELAY_ADDRESS)
                .map(|item| item.pid),
            Some(6780)
        );
    }

    #[test]
    fn netstat_ignores_established_and_other_ports() {
        assert!(parse_netstat_listeners(NETSTAT, 19635).is_empty());
    }

    #[test]
    fn tasklist_csv_keeps_commas_in_services() {
        let (process, services) =
            parse_tasklist_services("\"svchost.exe\",\"4680\",\"iphlpsvc\"\r\n").unwrap();
        assert_eq!(process, "svchost.exe");
        assert!(service_contains(services.as_deref(), PROXY_SERVICE));

        let (process, services) =
            parse_tasklist_services("\"wslrelay.exe\",\"6780\",\"N/A\"\r\n").unwrap();
        // 真机给的是带扩展名的 wslrelay.exe：判定必须认它，否则界面永远停在「正在启动」。
        assert!(is_relay_process(&process));
        assert!(is_relay_process("wslrelay"));
        assert!(is_relay_process("WSLRELAY.EXE"));
        assert!(!is_relay_process("svchost.exe"));
        assert_eq!(services, None);

        let (_, services) =
            parse_tasklist_services("\"svchost.exe\",\"1776\",\"RpcEptMapper,RpcSs\"\r\n").unwrap();
        assert_eq!(services.as_deref(), Some("RpcEptMapper,RpcSs"));
        assert!(!service_contains(services.as_deref(), PROXY_SERVICE));
    }

    #[test]
    fn tasklist_localized_no_match_is_none() {
        assert!(parse_tasklist_services("信息: 没有运行的任务匹配指定标准。\r\n").is_none());
    }

    #[test]
    fn wsl_list_decodes_utf16le_and_finds_default_state() {
        let running =
            "  NAME            STATE           VERSION\r\n* Ubuntu-24.04    Running         2\r\n";
        let bytes: Vec<u8> = running
            .encode_utf16()
            .flat_map(|unit| unit.to_le_bytes())
            .collect();
        assert_eq!(
            parse_wsl_default_state(&decode_wsl_list(&bytes)).as_deref(),
            Some("Running")
        );

        let stopped =
            "  NAME            STATE           VERSION\r\n* Ubuntu-24.04    Stopped         2\r\n";
        let bytes: Vec<u8> = stopped
            .encode_utf16()
            .flat_map(|unit| unit.to_le_bytes())
            .collect();
        assert_eq!(
            parse_wsl_default_state(&decode_wsl_list(&bytes)).as_deref(),
            Some("Stopped")
        );
    }

    #[test]
    fn wsl_list_falls_back_to_utf8() {
        let text = "  NAME   STATE   VERSION\n* Ubuntu-24.04  Running  2\n";
        assert_eq!(
            parse_wsl_default_state(&decode_wsl_list(text.as_bytes())).as_deref(),
            Some("Running")
        );
    }

    #[test]
    fn wsl_default_line_keeps_distro_name() {
        // 界面 WSL 行显示的发行版名来自这里，不能只测 STATE。
        let stopped =
            "  NAME            STATE           VERSION\r\n* Ubuntu-24.04    Stopped         2\r\n";
        let bytes: Vec<u8> = stopped
            .encode_utf16()
            .flat_map(|unit| unit.to_le_bytes())
            .collect();
        assert_eq!(
            parse_wsl_default_line(&decode_wsl_list(&bytes)),
            Some(("Ubuntu-24.04".to_owned(), "Stopped".to_owned()))
        );

        // 没有默认发行版（或输出不是预期格式）：回落到今天的探测，不猜。
        assert_eq!(
            parse_wsl_default_line("  NAME   STATE   VERSION\n  Ubuntu-24.04  Stopped  2\n"),
            None
        );
    }

    #[test]
    fn sidecar_records_are_isolated_per_deployment() {
        let root =
            std::env::temp_dir().join(format!("beecodeai-sharing-sidecar-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let v6 = SharingRecord {
            deployment: "v6".to_owned(),
            port: 9630,
            target_address: "127.0.0.1".to_owned(),
            target_port: 9630,
            created_at: "1".to_owned(),
        };
        let prod = SharingRecord {
            deployment: "prod".to_owned(),
            port: 19630,
            target_address: "127.0.0.1".to_owned(),
            target_port: 19630,
            created_at: "2".to_owned(),
        };
        for record in [&v6, &prod] {
            let path = record_path(&root, &record.deployment);
            std::fs::write(path, serde_json::to_string(record).unwrap()).unwrap();
        }
        let read = |deployment: &str| -> SharingRecord {
            let text = std::fs::read_to_string(record_path(&root, deployment)).unwrap();
            serde_json::from_str(&text).unwrap()
        };
        assert_eq!(read("v6"), v6);
        assert_eq!(read("prod"), prod);
        // 删一个不影响另一个。
        std::fs::remove_file(record_path(&root, "v6")).unwrap();
        assert_eq!(read("prod"), prod);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn cross_deployment_mapping_is_not_attributed() {
        // 同机两部署共用端口：映射存在但不是本部署的，就不能把自己的开关算成「开着」。
        assert!(!enabled_from(false, false));
        assert!(enabled_from(true, false));
        assert!(enabled_from(false, true));
    }

    fn facts() -> Facts {
        Facts {
            enabled: true,
            mapping: true,
            proxy_owned_by_iphlpsvc: true,
            relay_owned_by_wslrelay: true,
            firewall_allowed: true,
            iphlpsvc_running: true,
            wsl_stopped: false,
            starting: false,
            collecting_failed: false,
        }
    }

    #[test]
    fn decide_reports_unknown_before_off() {
        // 侧车丢了（记录不在）又采集失败：这时不能说「未开启」，规则可能还在开着端口。
        assert_eq!(
            decide(&Facts {
                collecting_failed: true,
                ..facts()
            }),
            SharingState::Unknown
        );
        assert_eq!(
            decide(&Facts {
                enabled: false,
                collecting_failed: true,
                ..facts()
            }),
            SharingState::Unknown
        );
    }

    #[test]
    fn decide_covers_every_branch() {
        assert_eq!(
            decide(&Facts {
                enabled: false,
                ..facts()
            }),
            SharingState::Off
        );
        assert_eq!(decide(&facts()), SharingState::Ready);
        assert_eq!(
            decide(&Facts {
                collecting_failed: true,
                ..facts()
            }),
            SharingState::Unknown
        );
        assert_eq!(
            decide(&Facts {
                wsl_stopped: true,
                ..facts()
            }),
            SharingState::WslStopped
        );
        assert_eq!(
            decide(&Facts {
                mapping: false,
                ..facts()
            }),
            SharingState::RulesMissing
        );
        assert_eq!(
            decide(&Facts {
                proxy_owned_by_iphlpsvc: false,
                ..facts()
            }),
            SharingState::PortTaken
        );
        assert_eq!(
            decide(&Facts {
                proxy_owned_by_iphlpsvc: false,
                iphlpsvc_running: false,
                ..facts()
            }),
            SharingState::RulesMissing
        );
        assert_eq!(
            decide(&Facts {
                relay_owned_by_wslrelay: false,
                ..facts()
            }),
            SharingState::RelayMissing
        );
        assert_eq!(
            decide(&Facts {
                relay_owned_by_wslrelay: false,
                starting: true,
                ..facts()
            }),
            SharingState::Starting
        );
        assert_eq!(
            decide(&Facts {
                firewall_allowed: false,
                ..facts()
            }),
            SharingState::FirewallMissing
        );
        // WSL 停着时不该报「转发未就绪」或「规则没建好」。
        assert_eq!(
            decide(&Facts {
                wsl_stopped: true,
                relay_owned_by_wslrelay: false,
                mapping: false,
                ..facts()
            }),
            SharingState::WslStopped
        );
    }
}
