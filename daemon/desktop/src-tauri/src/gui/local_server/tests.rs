//! 本机服务端的单元测试。
//!
//! 来源：拆分前的 `gui/local_server.rs` 第 1235–1650 行，逐行搬移，未改行为。

use super::*;

#[test]
fn tail_text_keeps_recent_container_log_lines() {
    // 安装器最多打印 60 行容器日志；详情要完整保留，不能在 8 行处截断。
    let lines: Vec<String> = (1..=DETAIL_TAIL_LINES + 20)
        .map(|index| format!("line {index}"))
        .collect();
    let text = tail_text(&lines);

    assert_eq!(text.lines().count(), DETAIL_TAIL_LINES);
    assert!(text.starts_with(&format!("line {}", lines.len() - DETAIL_TAIL_LINES + 1)));
    assert!(text.ends_with(&format!("line {}", lines.len())));
}

#[test]
fn health_waits_for_a_slow_server_beyond_three_seconds() {
    // 真实路径回归：服务端数据库探测预算 5 秒，读状态的客户端超时必须大于它。
    // 这里起一个 5 秒后才回响应的服务：旧的 3 秒超时会返回 None（界面判「服务不可用」），
    // 10 秒超时必须读到 ready。
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::time::{Duration, Instant};

    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let addr = listener.local_addr().expect("addr");
    std::thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf);
            std::thread::sleep(Duration::from_secs(5));
            let body = r#"{"ready":true,"initialized":false,"search":{"state":"normal"}}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(response.as_bytes());
        }
    });

    let started = Instant::now();
    let health = health(&format!("http://{addr}")).expect("10 秒超时内必须读到 health");
    assert!(health.ready);
    assert!(
        started.elapsed() >= Duration::from_secs(4),
        "必须真的等到慢服务端（否则测的不是超时放宽）"
    );
}

#[test]
fn install_script_accepts_current_and_legacy_shebang() {
    // 站点脚本现在是 env bash；旧版是 /bin/sh；两种都要能装。
    assert!(is_install_script("#!/bin/sh\n# BeeCodeAI\n"));
    assert!(is_install_script("#!/usr/bin/env bash\n# BeeCodeAI\n"));
    // 其他解释器、或没有 BeeCodeAI 标记的页面不能当脚本执行。
    assert!(!is_install_script("#!/bin/bash\n# BeeCodeAI\n"));
    assert!(!is_install_script("#!/bin/sh\n# other\n"));
    assert!(!is_install_script("<html>BeeCodeAI</html>"));
}

#[test]
fn sidecar_path_uses_exe_dir_except_macos_bundle() {
    assert_eq!(
        sidecar_path_for(Path::new("/opt/app/beecodeai-desktop"), false),
        Some(PathBuf::from("/opt/app/install-server.sh"))
    );
    assert_eq!(
        sidecar_path_for(
            Path::new("/Applications/App.app/Contents/MacOS/beecodeai-desktop"),
            true
        ),
        Some(PathBuf::from(
            "/Applications/App.app/Contents/Resources/install-server.sh"
        ))
    );
    assert_eq!(
        sidecar_path_for(Path::new("beecodeai-desktop"), false),
        Some(PathBuf::from("install-server.sh"))
    );
}

#[test]
fn resolve_install_script_prefers_packaged_for_non_prod() {
    let script = "#!/usr/bin/env bash\n# BeeCodeAI\n";
    let result = resolve_install_script("qa", Some(script.to_owned()), || {
        panic!("非 prod 不应下载站点脚本")
    });
    assert_eq!(result.unwrap(), script);
}

#[test]
fn resolve_install_script_requires_packaged_for_non_prod() {
    let result = resolve_install_script("qa", None, || panic!("非 prod 不应下载站点脚本"));
    assert!(result.unwrap_err().contains("install-server.sh"));
}

#[test]
fn resolve_install_script_rejects_invalid_packaged() {
    let result =
        resolve_install_script("qa", Some("<html>BeeCodeAI</html>".to_owned()), || {
            panic!("非 prod 不应下载站点脚本")
        });
    assert!(result.is_err());
}

#[test]
fn resolve_install_script_uses_site_for_prod() {
    let site = "#!/usr/bin/env bash\n# BeeCodeAI\n";
    let result =
        resolve_install_script("prod", Some("<html>".to_owned()), || Ok(site.to_owned()));
    assert_eq!(result.unwrap(), site);
}

#[cfg(not(windows))]
#[test]
fn install_args_leave_port_to_installer_on_non_windows() {
    // macOS/Linux 桌面不传端口和地址，交给安装器自动选。
    assert_eq!(
        install_args_for("qa", None).unwrap(),
        vec![
            "--no-daemon".to_owned(),
            "--deployment".to_owned(),
            "qa".to_owned()
        ]
    );
    let mut configured = BTreeMap::new();
    configured.insert("PORT".to_owned(), "9631".to_owned());
    configured.insert("PUBLIC_URL".to_owned(), "http://localhost:9631".to_owned());
    assert_eq!(
        install_args_for("qa", Some(&configured)).unwrap(),
        vec![
            "--no-daemon".to_owned(),
            "--deployment".to_owned(),
            "qa".to_owned()
        ]
    );
    assert_eq!(
        install_args_for("prod", Some(&configured)).unwrap()[2],
        "prod"
    );
}

#[test]
fn install_args_pass_detected_port_only_on_first_install() {
    let base = vec![
        "--no-daemon".to_owned(),
        "--deployment".to_owned(),
        "qa".to_owned(),
    ];
    let first = install_args_for_port("qa", None, Some(9631));
    assert!(first
        .windows(2)
        .any(|pair| pair[0] == "--port" && pair[1] == "9631"));
    assert!(first
        .windows(2)
        .any(|pair| pair[0] == "--public-url" && pair[1] == "http://localhost:9631"));
    assert!(!first.iter().any(|arg| arg.starts_with("--public-url=")));

    // 配置里已有端口和地址：不再传，避免覆盖用户已保存的值。
    let mut configured = BTreeMap::new();
    configured.insert("PORT".to_owned(), "9631".to_owned());
    configured.insert("PUBLIC_URL".to_owned(), "http://localhost:9631".to_owned());
    assert_eq!(
        install_args_for_port("qa", Some(&configured), Some(9631)),
        base
    );

    // 只有 ID、缺端口和地址（首装失败重试）：仍要补默认值。
    let mut id_only = BTreeMap::new();
    id_only.insert("BEECODEAI_SERVER_ID".to_owned(), "abc".to_owned());
    let retry = install_args_for_port("qa", Some(&id_only), Some(9632));
    assert!(retry
        .windows(2)
        .any(|pair| pair[0] == "--port" && pair[1] == "9632"));
}

#[test]
fn parse_listening_port_reads_ipv4_and_ipv6_addresses() {
    assert_eq!(
        parse_listening_port("LISTEN 0 4096 0.0.0.0:9630 0.0.0.0:*"),
        Some(9630)
    );
    assert_eq!(
        parse_listening_port("LISTEN 0 4096 [::]:9631 [::]:*"),
        Some(9631)
    );
    assert_eq!(
        parse_listening_port("LISTEN 0 4096 127.0.0.53%lo:53 0.0.0.0:*"),
        Some(53)
    );
    assert_eq!(
        parse_listening_port("State Recv-Q Send-Q Local Address:Port Peer Address:Port"),
        None
    );
}

#[test]
fn pick_free_port_skips_listening_candidates() {
    let busy = [9630, 9631];
    assert_eq!(
        pick_free_port(PORT, PORT_SCAN_LIMIT, |port| !busy.contains(&port)),
        Ok(9632)
    );
    assert_eq!(
        pick_free_port(PORT, PORT_SCAN_LIMIT, |_| false).unwrap_err(),
        "9630 起没有空闲端口；先释放一个端口再重试"
    );
}

#[cfg(unix)]
#[test]
fn output_with_timeout_kills_hung_command() {
    let mut command = Command::new("sleep");
    command.arg("10");
    let started = Instant::now();
    let result = output_with_timeout(&mut command, Duration::from_millis(100));
    assert!(result.is_err(), "超时必须返回错误，不能挂住安装");
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "超时后要立即返回，实际等待 {:?}",
        started.elapsed()
    );
}
#[test]
fn deploy_port_from_falls_back_to_default() {
    assert_eq!(deploy_port_from("PORT=9631\n", PORT), 9631);
    assert_eq!(deploy_port_from("PUBLIC_URL=http://a\n", PORT), PORT);
    assert_eq!(deploy_port_from("PORT=not-a-port\n", PORT), PORT);
    assert_eq!(deploy_port_from("PORT=\n", PORT), PORT);
}

#[cfg(not(windows))]
#[test]
fn read_env_text_at_reads_config_deploy_env() {
    // 非 Windows 的 std::fs 读取分支在 Windows 机器上跑不到（那边走 wsl cat），用临时 HOME 覆盖。
    let home =
        std::env::temp_dir().join(format!("beecodeai-deploy-test-{}", std::process::id()));
    let config = home.join("deploy").join("beecodeai-qa").join("config");
    std::fs::create_dir_all(&config).expect("create config dir");
    std::fs::write(
        config.join("deploy.env"),
        "PORT=9631\nPUBLIC_URL=http://localhost:9631\n",
    )
    .expect("write deploy.env");
    let text =
        read_env_text_at_for(home.to_str().expect("utf8 home"), "qa").expect("read deploy.env");
    assert_eq!(deploy_port_from(&text, PORT), 9631);
    assert!(text.contains("PUBLIC_URL=http://localhost:9631"));
    let _ = std::fs::remove_dir_all(&home);
    // 没有配置文件时不臆造：读不到就是 None。
    let empty =
        std::env::temp_dir().join(format!("beecodeai-deploy-empty-{}", std::process::id()));
    assert!(read_env_text_at_for(empty.to_str().expect("utf8 home"), "qa").is_none());
}

#[test]
fn parse_env_ignores_comments_and_crlf() {
    let vars =
        parse_env("# 注释\r\nDEPLOYMENT=prod\r\nPUBLIC_URL=http://localhost:9630\r\n\r\n");
    assert_eq!(vars.get("DEPLOYMENT").map(String::as_str), Some("prod"));
    assert_eq!(
        vars.get("PUBLIC_URL").map(String::as_str),
        Some("http://localhost:9630")
    );
}

#[test]
fn first_value_prefers_known_keys() {
    let vars = parse_env("BOOTSTRAP_CODE=ABC\nBEECODEAI_SERVER_BOOTSTRAP_CODE=XYZ\n");
    assert_eq!(
        first_value(
            &vars,
            &["BOOTSTRAP_CODE", "BEECODEAI_SERVER_BOOTSTRAP_CODE"]
        ),
        Some("ABC".to_owned())
    );
    let vars = parse_env("PUBLIC_URL=\nBEECODEAI_SERVER_PUBLIC_URL=http://a\n");
    assert_eq!(
        first_value(&vars, &["PUBLIC_URL", "BEECODEAI_SERVER_PUBLIC_URL"]),
        Some("http://a".to_owned())
    );
}

#[test]
fn wsl_stopped_status_is_readable() {
    let status = wsl_stopped_status("Ubuntu-24.04".to_owned());
    let wsl = status.wsl.expect("wsl 段要保留发行版信息");
    assert!(wsl.available);
    assert!(wsl.stopped);
    assert_eq!(wsl.distro, "Ubuntu-24.04");
    // 停着时读不到安装状态，不能谎称装过或没装过。
    assert!(!status.installed);
    assert_eq!(status.docker.detail, "WSL 已停止");
    // WSL2 停止仍可一键安装（点安装会拉起 WSL），不给「装不了」的提示。
    assert!(status.guidance.is_empty());
}

#[test]
fn windows_install_uses_fixed_wrapper_and_argv() {
    let args = windows_install_args(
        "tester",
        &[
            "--no-daemon".to_owned(),
            "--deployment".to_owned(),
            "prod".to_owned(),
        ],
    );
    // 用户名与参数是独立 argv，不拼进 root shell 源码。
    assert_eq!(
        args,
        vec!["--run-as", "tester", "--no-daemon", "--deployment", "prod"]
    );
    // wrapper 是常量：随机目录、降权后可读、EXIT trap 清理、参数只经 "$@" 转交。
    assert!(WINDOWS_INSTALL_WRAPPER.contains("d=$(mktemp -d /tmp/beecodeai-install.XXXXXX)"));
    assert!(!WINDOWS_INSTALL_WRAPPER.contains("/tmp/beecodeai-local-server-install.sh"));
    assert!(WINDOWS_INSTALL_WRAPPER.contains("chmod 755 \"$d\""));
    assert!(WINDOWS_INSTALL_WRAPPER.contains("chmod 644 \"$d/install.sh\""));
    assert!(WINDOWS_INSTALL_WRAPPER.contains("trap 'rm -rf \"$d\"' EXIT"));
    assert!(WINDOWS_INSTALL_WRAPPER.contains("bash \"$d/install.sh\" \"$@\""));
    // 调用方数据不出现在 wrapper 里。
    assert!(!WINDOWS_INSTALL_WRAPPER.contains("tester"));
}

#[test]
fn real_wsl1_output_is_detected_as_not_installable() {
    // 真机真实输出（UTF-16LE）：默认发行版是 WSL1，且处于 Stopped。
    let captured = "  NAME            STATE           VERSION\r\n* Ubuntu-QA       Stopped         1\r\n  Ubuntu-24.04    Stopped         2\r\n";
    let bytes: Vec<u8> = captured
        .encode_utf16()
        .flat_map(|unit| unit.to_le_bytes())
        .collect();
    let text = crate::lan_sharing::decode_wsl_list(&bytes);
    let (distro, state, version) =
        crate::lan_sharing::parse_wsl_default_line(&text).expect("解析默认发行版");
    assert_eq!(distro, "Ubuntu-QA");
    assert_eq!(state, "Stopped");
    assert_eq!(version, Some(1), "真实输出里的 VERSION 列要读到");
    // 版本优先于 Stopped：WSL1 停止也按「装不了」处理。
    let status = wsl1_status(distro, false);
    assert!(!status.wsl.as_ref().unwrap().available);
    assert_eq!(status.guidance, WSL2_MISSING_GUIDANCE);
}

#[test]
fn read_status_does_not_touch_stopped_wsl() {
    // WSL2 停着：保持 v10 的「不读配置、不唤醒」。读配置要进 WSL（`wsl -e`），
    // 会顺带把发行版、Docker 和服务拉起来。
    let status = read_status(wsl_stopped_status("Ubuntu-24.04".to_owned()));
    assert!(!status.installed);
    assert!(status.public_url.is_none());
    assert!(status.guidance.is_empty());
    assert!(status.wsl.as_ref().unwrap().stopped);
}

#[test]
fn read_status_does_not_touch_stopped_wsl1() {
    // 停着的 WSL1：装不了，但也不能为了读地址把它拉起来。
    let status = read_status(wsl1_status("Ubuntu-QA".to_owned(), true));
    assert!(!status.installed);
    assert!(status.public_url.is_none(), "停着的 WSL1 不该读配置");
    assert_eq!(status.guidance, WSL2_MISSING_GUIDANCE);
}

#[test]
fn read_status_keeps_wsl1_state_uninstalled() {
    // 真机踩到的路径：WSL1 被正确识别后，read_status 仍去读转换前留下的配置，
    // 把页面覆盖成「已安装 + 已停止」，安装指引消失。这里固化「不读」。
    let status = read_status(wsl1_status("Ubuntu-QA".to_owned(), false));
    assert!(!status.installed, "WSL1 不能被标成已安装");
    assert_eq!(status.guidance, WSL2_MISSING_GUIDANCE);
    assert!(!status.wsl.as_ref().unwrap().available);
}

#[test]
fn wsl1_status_is_not_installable_and_has_guidance() {
    let status = wsl1_status("Ubuntu-20.04".to_owned(), false);
    let wsl = status.wsl.expect("wsl 段要保留发行版信息");
    // WSL1 装不了：前端靠 available=false 换成「查看安装指引」。
    assert!(!wsl.available);
    assert!(!wsl.stopped);
    assert_eq!(status.guidance, WSL2_MISSING_GUIDANCE);
    assert_eq!(status.docker.detail, "默认发行版是 WSL1");
}

#[test]
fn deploy_env_path_is_quick_installer_layout() {
    let path = deploy_env_path_for("qa");
    assert!(path.ends_with("config/deploy.env"));
    assert!(path.contains("beecodeai-qa"));
    assert_eq!(deploy_dir_for("qa"), "~/deploy/beecodeai-qa");
}

#[test]
fn compose_script_matches_install_layout() {
    let script = compose_script_for("qa", "stop");
    // 环境文件只有 config/deploy.env 一处，不再有部署根 .env 兜底。
    assert!(script.contains("ENV=\"$DIR/config/deploy.env\""));
    assert!(!script.contains("$DIR/.env"));
    assert!(script.contains("beecodeai-qa"));
    assert!(script.ends_with("stop\n"));
    assert!(compose_script_for("qa", "up -d").ends_with("up -d\n"));
}

#[test]
fn compose_script_waits_for_docker_with_sudo_fallback() {
    let script = compose_script("up -d");
    // WSL 冷启动竞态：先等 dockerd，再判失败；没装过用 3 区分。
    assert!(script.contains("while [ $i -lt 30 ]"));
    assert!(script.contains("sudo -n docker info"));
    assert!(script.contains("sudo -n service docker start"));
    assert!(script.contains("exit 3"));
}
