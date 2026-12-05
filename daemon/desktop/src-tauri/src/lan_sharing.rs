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

// 状态枚举与 GUI/headless 共用一份定义（JSON 形状只在这里定义）。
pub use crate::platform::sharing::SharingState;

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

/// 共享监听端口的两个子段：prod 独占上面 50 个，非 prod 共用下面 50 个。
///
/// 放在 45448 端口表（最高 7899）之上、Windows 服务端自动段（9630–9729）之下：
/// 服务端在 9630 时共享不会挡住它，服务端以后新装/重启也不会撞上共享占着的端口。
pub const PROD_SHARING_START: u16 = 9580;
pub const NONPROD_SHARING_START: u16 = 9530;
pub const SHARING_SLOTS: u16 = 50;

/// prod 是唯一的正式部署代号；其它代号都按非 prod 处理。
pub fn is_prod(deployment: &str) -> bool {
    deployment == "prod"
}

/// Java `String.hashCode` 的稳定映射；负数也落到 `0..SHARING_SLOTS`。
pub fn sharing_slot(deployment: &str) -> u16 {
    let mut hash: i32 = 0;
    for unit in deployment.encode_utf16() {
        hash = hash.wrapping_mul(31).wrapping_add(i32::from(unit));
    }
    hash.rem_euclid(i32::from(SHARING_SLOTS)) as u16
}

/// 本部署的共享端口段（闭区间）。
pub fn sharing_range(deployment: &str) -> (u16, u16) {
    let start = if is_prod(deployment) {
        PROD_SHARING_START
    } else {
        NONPROD_SHARING_START
    };
    (start, start + SHARING_SLOTS - 1)
}

/// 按部署代号算出的首选端口；只是起点，被占用时在段内顺延。
pub fn preferred_sharing_port(deployment: &str) -> u16 {
    let (start, _) = sharing_range(deployment);
    start + sharing_slot(deployment)
}

pub fn in_sharing_range(deployment: &str, port: u16) -> bool {
    let (start, end) = sharing_range(deployment);
    (start..=end).contains(&port)
}

/// 首选开始、段内回绕的候选顺序。
pub fn sharing_candidates(deployment: &str) -> Vec<u16> {
    let (start, end) = sharing_range(deployment);
    let size = u32::from(end - start + 1);
    let preferred = u32::from(preferred_sharing_port(deployment));
    (0..size)
        .map(|step| (u32::from(start) + (preferred - u32::from(start) + step) % size) as u16)
        .collect()
}

/// 选定的共享监听端口：只在选中值 ≠ 首选时存在，缺失 = 首选。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SharingPortChoice {
    pub deployment: String,
    pub port: u16,
}

/// 选择文件的文件名带部署代号；同机两个部署各写各的，互不覆盖。
pub fn port_choice_path(root: &Path, deployment: &str) -> PathBuf {
    root.join(format!("sharing-port-{deployment}.json"))
}

/// 解析选择文件：代号或端口段对不上，都按「没有文件」处理，回首选。
pub fn parse_port_choice(text: &str, deployment: &str) -> Option<SharingPortChoice> {
    let choice: SharingPortChoice = serde_json::from_str(text).ok()?;
    (choice.deployment == deployment && in_sharing_range(deployment, choice.port)).then_some(choice)
}

/// netstat 的一条 TCP LISTENING。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortListener {
    pub port: u16,
    pub address: String,
    pub pid: u32,
}

/// 解析 `netstat -ano` 的全部 TCP LISTENING 行：开启共享时一次扫描够所有候选端口用。
/// 状态列与协议名都不本地化（实测中文系统也是 `LISTENING`）。
pub fn parse_netstat(text: &str) -> Vec<PortListener> {
    let mut listeners = Vec::new();
    for line in text.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() < 5 || fields[0] != "TCP" || fields[3] != "LISTENING" {
            continue;
        }
        let Some((address, local_port)) = fields[1].rsplit_once(':') else {
            continue;
        };
        let Ok(port) = local_port.parse::<u16>() else {
            continue;
        };
        let Ok(pid) = fields[4].parse::<u32>() else {
            continue;
        };
        listeners.push(PortListener {
            port,
            address: address.to_owned(),
            pid,
        });
    }
    listeners
}

/// 解析 `netstat -ano`：按端口过滤，留下地址与 PID。
pub fn parse_netstat_listeners(text: &str, port: u16) -> Vec<Listener> {
    parse_netstat(text)
        .into_iter()
        .filter(|item| item.port == port)
        .map(|item| Listener {
            address: item.address,
            pid: item.pid,
        })
        .collect()
}

/// portproxy 表的一条：监听端口 → 目标。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProxyEntry {
    pub listen_port: u16,
    pub target_address: String,
    pub target_port: u16,
}

/// 解析 `netsh interface portproxy show v4tov4`：只认 `0.0.0.0` 的监听行。
pub fn parse_portproxy(text: &str) -> Vec<ProxyEntry> {
    let mut entries = Vec::new();
    for line in text.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() < 4 || fields[0] != PROXY_ADDRESS {
            continue;
        }
        let (Ok(listen_port), Ok(target_port)) =
            (fields[1].parse::<u16>(), fields[3].parse::<u16>())
        else {
            continue;
        };
        entries.push(ProxyEntry {
            listen_port,
            target_address: fields[2].to_owned(),
            target_port,
        });
    }
    entries
}

/// 从 `netsh advfirewall firewall show rule name=all` 的输出里找回本部署的共享端口。
///
/// 规则名 `BeeCodeAI-<部署>-<端口>` 是我们写的 ASCII，扫描整段输出即可，
/// 不依赖本地化的字段标签。旧版本留在 9630 上的规则也会被找出来，供重开时清掉。
pub fn parse_rule_ports(text: &str, deployment: &str) -> Vec<u16> {
    let prefix = format!("BeeCodeAI-{deployment}-");
    let mut ports: Vec<u16> = Vec::new();
    for (index, _) in text.match_indices(&prefix) {
        let rest = &text[index + prefix.len()..];
        let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
        if let Ok(port) = digits.parse::<u16>() {
            if port > 0 && !ports.contains(&port) {
                ports.push(port);
            }
        }
    }
    ports.sort_unstable();
    ports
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

/// 取默认发行版（行首 `*`）的名称、STATE 与 VERSION。不依赖表头：表头随语言变。
/// VERSION 是最后一列；解析不出（老输出/名称含空格）时为 None，调用方按未知处理。
pub fn parse_wsl_default_line(text: &str) -> Option<(String, String, Option<u8>)> {
    for line in text.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.first() != Some(&"*") || fields.len() < 3 {
            continue;
        }
        let version = fields.last().and_then(|value| value.parse::<u8>().ok());
        return Some((fields[1].to_owned(), fields[2].to_owned(), version));
    }
    None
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
    pub firewall_allowed: bool,
    pub iphlpsvc_running: bool,
    pub collecting_failed: bool,
}

/// 判定顺序即用户看到的指引顺序，不能并列：
/// 采集失败排在最前——此时「有没有开着」本身读不到，说「未开启」会把开着的端口藏起来。
pub fn decide(facts: &Facts) -> SharingState {
    if facts.collecting_failed {
        return SharingState::Unknown;
    }
    if !facts.enabled {
        return SharingState::Off;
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
            parse_wsl_default_line(&decode_wsl_list(&bytes)).map(|(_, state, _)| state),
            Some("Running".to_owned())
        );

        let stopped =
            "  NAME            STATE           VERSION\r\n* Ubuntu-24.04    Stopped         2\r\n";
        let bytes: Vec<u8> = stopped
            .encode_utf16()
            .flat_map(|unit| unit.to_le_bytes())
            .collect();
        assert_eq!(
            parse_wsl_default_line(&decode_wsl_list(&bytes)).map(|(_, state, _)| state),
            Some("Stopped".to_owned())
        );
    }

    #[test]
    fn wsl_list_falls_back_to_utf8() {
        let text = "  NAME   STATE   VERSION\n* Ubuntu-24.04  Running  2\n";
        assert_eq!(
            parse_wsl_default_line(&decode_wsl_list(text.as_bytes())).map(|(_, state, _)| state),
            Some("Running".to_owned())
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
            Some(("Ubuntu-24.04".to_owned(), "Stopped".to_owned(), Some(2)))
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
            firewall_allowed: true,
            iphlpsvc_running: true,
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
                firewall_allowed: false,
                ..facts()
            }),
            SharingState::FirewallMissing
        );
    }

    #[test]
    fn sharing_slot_matches_java_hash() {
        // Java String.hashCode 后 floorMod(50)：负数哈希也要落在 0..49。
        assert_eq!(sharing_slot("prod"), 37);
        assert_eq!(sharing_slot("qa"), 0);
        assert_eq!(sharing_slot("v6"), 12);
        assert_eq!(sharing_slot("t45448"), 25);
        assert_eq!(sharing_slot("t45448b"), 45);
        assert_eq!(preferred_sharing_port("prod"), 9617);
        assert_eq!(preferred_sharing_port("qa"), 9530);
        assert_eq!(preferred_sharing_port("v6"), 9542);
    }

    #[test]
    fn sharing_segments_stay_below_server_band() {
        assert_eq!(sharing_range("prod"), (9580, 9629));
        assert_eq!(sharing_range("v6"), (9530, 9579));
        for deployment in ["prod", "qa", "v6", "t45448"] {
            let (start, end) = sharing_range(deployment);
            assert!(end < 9630, "共享段必须低于服务端自动段");
            assert!(in_sharing_range(deployment, start));
            assert!(in_sharing_range(deployment, end));
            assert!(!in_sharing_range(deployment, start - 1));
            assert!(!in_sharing_range(deployment, end + 1));
        }
        assert!(preferred_sharing_port("prod") >= 9580);
        assert!(preferred_sharing_port("v6") < 9580);
    }

    #[test]
    fn sharing_candidates_start_at_preferred_and_wrap_once() {
        let candidates = sharing_candidates("v6");
        assert_eq!(candidates.len(), 50);
        assert_eq!(candidates[0], 9542);
        assert_eq!(candidates[49], 9541);
        // 9542 到段尾 9579 是 38 个；第 39 个回绕到段首 9530。
        assert_eq!(candidates[37], 9579);
        assert_eq!(candidates[38], 9530);
        let mut unique = candidates.clone();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), 50);
        assert!(sharing_candidates("prod").iter().all(|port| *port >= 9580));
        assert!(sharing_candidates("v6").iter().all(|port| *port <= 9579));
    }

    #[test]
    fn port_choice_requires_same_deployment_and_segment() {
        assert_eq!(
            parse_port_choice(r#"{"deployment":"v6","port":9543}"#, "v6").map(|choice| choice.port),
            Some(9543)
        );
        // 别的部署、段外端口、坏 JSON：都按「没有文件」回首选。
        assert!(parse_port_choice(r#"{"deployment":"qa","port":9543}"#, "v6").is_none());
        assert!(parse_port_choice(r#"{"deployment":"v6","port":9617}"#, "v6").is_none());
        assert!(parse_port_choice("not json", "v6").is_none());
        // prod 只认 9580–9629。
        assert!(parse_port_choice(r#"{"deployment":"prod","port":9543}"#, "prod").is_none());
        assert_eq!(
            port_choice_path(Path::new("root"), "v6"),
            Path::new("root").join("sharing-port-v6.json")
        );
    }

    #[test]
    fn rule_names_recover_ports_per_deployment() {
        // netsh 的字段标签随系统语言变，规则名值不变：只按 ASCII 规则名找。
        let listing = "规则名称:                             BeeCodeAI-v6-9542
已启用:                               是
规则名称:                             BeeCodeAI-v60-9543
规则名称:                             BeeCodeAI-v6-9545
规则名称:                             SomeOtherRule-9542
";
        assert_eq!(parse_rule_ports(listing, "v6"), vec![9542, 9545]);
        assert_eq!(parse_rule_ports(listing, "v60"), vec![9543]);
        assert!(parse_rule_ports("no rules", "v6").is_empty());
        // 旧版本留在 9630 上的规则也要找回来清理，不能被共享段过滤掉。
        assert_eq!(
            parse_rule_ports("规则名称: BeeCodeAI-v6-9630", "v6"),
            vec![9630]
        );
    }

    #[test]
    fn portproxy_entries_parse_listen_and_target() {
        let text = "侦听 ipv4 地址                            连接到 ipv4 地址

地址            端口        地址            端口
--------------- ----------  --------------- ----------
0.0.0.0         9542        127.0.0.1       9630
0.0.0.0         19630       127.0.0.1       19631
";
        assert_eq!(
            parse_portproxy(text),
            vec![
                ProxyEntry {
                    listen_port: 9542,
                    target_address: "127.0.0.1".to_owned(),
                    target_port: 9630
                },
                ProxyEntry {
                    listen_port: 19630,
                    target_address: "127.0.0.1".to_owned(),
                    target_port: 19631
                },
            ]
        );
    }

    #[test]
    fn netstat_scan_keeps_every_port() {
        let all = parse_netstat(NETSTAT);
        assert!(all
            .iter()
            .any(|item| item.port == 9630 && item.address == "0.0.0.0"));
        assert!(all.iter().any(|item| item.port == 445));
        assert_eq!(parse_netstat_listeners(NETSTAT, 9630).len(), 4);
    }
}
