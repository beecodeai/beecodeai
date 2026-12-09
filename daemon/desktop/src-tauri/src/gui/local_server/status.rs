//! 部署环境变量、端口与健康状态读取。
//!
//! 来源：拆分前的 `gui/local_server.rs` 第 371–568 行，逐行搬移，未改行为。

use std::collections::BTreeMap;
use std::time::Duration;

use super::*;

use super::detect::detect;
#[cfg(not(windows))]
use super::detect::docker_binary;
#[cfg(windows)]
use super::detect::{windows_lan_ip, wsl, wsl_default, wsl_stopped};
/// 是否已经装过本机服务端（决定共享开关是否显示）。
///
/// WSL 停着时不读：读它要进 WSL（`wsl -e`），会把被回收的发行版拉起来。
/// 读不到就当没装——服务端一启动就会恢复判定，共享卡片随即回来。
pub(crate) fn env_present() -> bool {
    #[cfg(windows)]
    if wsl_stopped() {
        return false;
    }
    read_env_text().is_some()
}


pub(crate) fn read_env_text() -> Option<String> {
    #[cfg(windows)]
    {
        let path = deploy_env_path();
        if let Ok(text) = wsl(&format!("cat {path} 2>/dev/null")) {
            if !text.trim().is_empty() {
                return Some(text);
            }
        }
        None
    }
    #[cfg(not(windows))]
    {
        let home = std::env::var("HOME").ok()?;
        read_env_text_at(&home)
    }
}


/// 非 Windows 的读配置文件路径；把 home 抽成参数，单测才能指到临时目录。
///
/// 这个分支在 Windows 上不会执行（那边走 `wsl cat`），所以只在非 Windows 编译。
#[cfg(not(windows))]
pub(crate) fn read_env_text_at_for(home: &str, deployment: &str) -> Option<String> {
    let path = deploy_env_path_for(deployment).replacen('~', home, 1);
    std::fs::read_to_string(path).ok()
}


#[cfg(not(windows))]
pub(crate) fn read_env_text_at(home: &str) -> Option<String> {
    read_env_text_at_for(home, &deployment())
}


/// 从 deploy.env 文本读服务端发布端口；缺 `PORT` 或值非法时回落 `default`。
pub(crate) fn deploy_port_from(text: &str, default: u16) -> u16 {
    parse_env(text)
        .get("PORT")
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(default)
}


/// 部署实际使用的服务端发布端口（`install-quick.sh` 写在 `config/deploy.env`）。
pub(crate) fn deploy_port() -> u16 {
    read_env_text()
        .map(|text| deploy_port_from(&text, PORT))
        .unwrap_or(PORT)
}


/// 解析 deploy.env；注释与空行跳过，值去掉首尾空白。
pub(crate) fn parse_env(text: &str) -> BTreeMap<String, String> {
    let mut vars = BTreeMap::new();
    for line in text.lines() {
        let line = line.trim_end_matches('\r').trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        vars.insert(key.trim().to_owned(), value.trim().to_owned());
    }
    vars
}


pub(crate) fn first_value(vars: &BTreeMap<String, String>, keys: &[&str]) -> Option<String> {
    keys.iter()
        .filter_map(|key| vars.get(*key))
        .find(|value| !value.is_empty())
        .cloned()
}


pub(crate) struct Health {
    pub(crate) ready: bool,
    initialized: Option<bool>,
    build_id: Option<String>,
    deployment: Option<String>,
    search_state: Option<String>,
}


pub(crate) fn health(url: &str) -> Option<Health> {
    let endpoint = format!("{}/api/server/health", url.trim_end_matches('/'));
    // 10 秒：这个请求读 ready/initialized/search，服务端数据库探测预算是 5 秒，
    // 读状态的客户端超时必须大于它，否则慢库会被误判成「服务不可用」。
    let request = ureq::post(&endpoint)
        .timeout(Duration::from_secs(10))
        .set("content-type", "application/json");
    let response = request.send_string("{}").ok()?;
    let body = response.into_string().ok()?;
    let value = serde_json::from_str::<serde_json::Value>(&body).ok()?;
    let text = |value: &serde_json::Value, key: &str| {
        value
            .get(key)
            .and_then(|item| item.as_str())
            .map(str::to_owned)
    };
    Some(Health {
        ready: value.get("ready").and_then(|item| item.as_bool()) == Some(true),
        initialized: value.get("initialized").and_then(|item| item.as_bool()),
        build_id: text(&value, "buildId"),
        deployment: text(&value, "deployment"),
        search_state: value
            .get("search")
            .and_then(|search| search.get("state"))
            .and_then(|state| state.as_str())
            .map(str::to_owned),
    })
}


pub(crate) fn is_loopback_url(url: &str) -> bool {
    let rest = url.split("://").nth(1).unwrap_or(url);
    let host = rest.split('/').next().unwrap_or(rest);
    let host = host.rsplit('@').next().unwrap_or(host);
    let host = if host.starts_with('[') {
        host.split(']')
            .next()
            .unwrap_or(host)
            .trim_start_matches('[')
            .to_owned()
    } else {
        host.split(':').next().unwrap_or(host).to_owned()
    };
    matches!(host.as_str(), "localhost" | "127.0.0.1" | "::1")
}


pub(crate) fn read_status(mut status: LocalServerStatus) -> LocalServerStatus {
    // WSL2 停着：保持原保护——读配置要进 WSL（`wsl -e`），会把发行版、Docker 和服务
    // 一起拉起来。停止状态等用户点「启动」，这里什么都不读。
    if status.wsl.as_ref().is_some_and(|wsl| wsl.stopped) {
        return status;
    }
    // 不是 WSL2（WSL1 / 没有可用发行版）：装不了，但配置里的**访问地址**是判断
    // 「保存的业务地址是不是这台机器」的唯一依据；缺了它，本机用户转 WSL1 后会被判成
    // 远程，安装指引消失（真机踩到）。没有发行版时进不去，直接返回。
    let not_installable = status.wsl.as_ref().is_some_and(|wsl| !wsl.available);
    if not_installable && status.wsl.as_ref().is_none_or(|wsl| wsl.distro.is_empty()) {
        return status;
    }
    let Some(text) = read_env_text() else {
        return status;
    };
    let vars = parse_env(&text);
    let url = first_value(&vars, &["PUBLIC_URL", "BEECODEAI_SERVER_PUBLIC_URL"]);
    let code = first_value(
        &vars,
        &["BOOTSTRAP_CODE", "BEECODEAI_SERVER_BOOTSTRAP_CODE"],
    );
    let deployment = first_value(&vars, &["DEPLOYMENT", "BEECODEAI_SERVER_DEPLOYMENT"]);
    // 端口也用这份已解析的配置，不再为报错文案多读一次配置。
    let port = first_value(&vars, &["PORT"])
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(PORT);
    if not_installable {
        // 只带地址，不标已安装、不带登录码：页面仍走「装不了 + 安装指引」。
        status.public_url = url;
        return status;
    }
    // 「装成过」只看安装器在**全流程成功**时写的 INSTALLED_BUILD_ID。
    // 安装器在装容器之前就写了 deploy.env，若按「有配置」判已装，装失败会显示成
    // 「已安装 / 已停止」，把失败藏起来、还让用户失去「安装并启动」入口。
    status.installed = first_value(&vars, &["INSTALLED_BUILD_ID"]).is_some_and(|id| !id.is_empty());
    if let Some(deployment) = deployment {
        status.deployment = deployment;
    }
    status.local_only = url.as_deref().is_none_or(is_loopback_url);
    status.public_url = url.clone();
    if let Some(url) = url {
        if let Some(health) = health(&url) {
            // 端口可能被另一套本机服务端占着：部署代号不一致就不算我们的服务在跑。
            let same_deployment = health
                .deployment
                .as_deref()
                .is_none_or(|deployment| deployment == status.deployment);
            status.running = health.ready && same_deployment;
            status.initialized = health.initialized;
            status.server_build_id = health.build_id;
            status.search_state = health.search_state;
            if !same_deployment {
                status.error = Some(format!(
                    "{port} 端口上运行的是另一个本机服务端，不是这个部署"
                ));
            }
        }
    }
    status.bootstrap_code = code;
    status
}
