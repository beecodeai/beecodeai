use super::*;

#[test]
fn computer_config_parses_canonical_fields() {
    let token = format!("7.{}", "A".repeat(43));
    let text = format!(
        r#"{{"serverUrl":"http://100.64.0.1:9630","computerId":7,"computerToken":"{token}"}}"#
    );
    let config = parse_computer_config(&text).expect("valid config");
    assert_eq!(config.server_url, "http://100.64.0.1:9630");
    assert_eq!(config.computer_id, 7);
    assert_eq!(config.computer_token, token);
}

#[test]
fn computer_config_matches_ts_contract_strictly() {
    let token = |id: u64| format!("{id}.{}", "A".repeat(43));
    let document = |extra: &str, url: &str, id: i64, tok: &str| {
        format!(r#"{{"serverUrl":"{url}","computerId":{id},"computerToken":"{tok}"{extra}}}"#)
    };
    // 5 字段 root 形态（多余字段）必须拒绝，避免静默吞掉 deployment/dataRoot。
    assert!(parse_computer_config(&document(
        r#","deployment":"v6","dataRoot":"/abs/.beecodeai-v6""#,
        "http://x",
        1,
        &token(1),
    ))
    .is_err());
    // serverUrl 必须是 origin。
    assert!(parse_computer_config(&document("", "http://x/prefix", 1, &token(1))).is_err());
    assert!(parse_computer_config(&document("", "http://x/?a=1", 1, &token(1))).is_err());
    // 默认端口归一。
    let normalized = parse_computer_config(&document("", "http://x:80", 1, &token(1))).unwrap();
    assert_eq!(normalized.server_url, "http://x");
    // token 前缀必须绑定 computerId。
    assert!(parse_computer_config(&document("", "http://x", 1, &token(2))).is_err());
    // token 形态非法。
    assert!(parse_computer_config(&document("", "http://x", 1, "abc")).is_err());
    // computerId 必须是正安全整数。
    assert!(parse_computer_config(&document("", "http://x", -1, &token(1))).is_err());
}

#[test]
fn computer_config_rejects_missing_or_invalid_fields() {
    assert!(parse_computer_config("not json").is_err());
    assert!(parse_computer_config(r#"{"computerId":7,"computerToken":"abc"}"#).is_err());
    assert!(parse_computer_config(r#"{"serverUrl":"http://x","computerToken":"abc"}"#).is_err());
    assert!(
        parse_computer_config(r#"{"serverUrl":"ftp://x","computerId":1,"computerToken":"a"}"#)
            .is_err()
    );
}

#[test]
fn sync_endpoint_uses_absolute_path() {
    assert_eq!(
        sync_endpoint("http://host:9630").unwrap(),
        "http://host:9630/api/daemon/desktop/sync"
    );
    assert_eq!(
        sync_endpoint("https://host/prefix").unwrap(),
        "https://host/api/daemon/desktop/sync"
    );
}

#[test]
fn sync_body_only_carries_contract_fields() {
    let body = DesktopSyncRequest::new(Some("b1".into()), SyncStatus::Ok, None).to_body();
    assert_eq!(body, r#"{"installedBuildId":"b1","status":"ok"}"#);
    let failed = DesktopSyncRequest::new(None, SyncStatus::Failed, Some("boom".into())).to_body();
    assert_eq!(
        failed,
        r#"{"installedBuildId":null,"status":"failed","lastError":"boom"}"#
    );
}

#[test]
fn sync_response_none_and_install() {
    assert_eq!(
        parse_sync_response(br#"{"action":"none"}"#, "http://h:1").unwrap(),
        SyncOutcome::None
    );
    let plan = parse_sync_response(
        br#"{"action":"install","buildId":"b2","path":"/dl/b2/beecodeai-windows-x64.exe","sha256":"aa"}"#,
        "http://h:1",
    );
    // sha256 "aa" is not 64 hex chars → invalid
    assert!(plan.is_err());
    let plan = parse_sync_response(
        &format!(
            r#"{{"action":"install","buildId":"b2","path":"/dl/b2/beecodeai-windows-x64.exe","sha256":"{}"}}"#,
            "a".repeat(64)
        )
        .into_bytes(),
        "http://h:1",
    )
    .expect("valid plan");
    match plan {
        SyncOutcome::Install(plan) => {
            assert_eq!(plan.build_id, "b2");
            assert_eq!(plan.url, "http://h:1/dl/b2/beecodeai-windows-x64.exe");
            assert_eq!(plan.sha256, "a".repeat(64));
        }
        _ => panic!("expected install"),
    }
}

#[test]
fn sync_response_rejects_invalid_and_cross_origin_and_unknown_action() {
    assert!(parse_sync_response(b"not json", "http://h:1").is_err());
    assert!(parse_sync_response(br#"{"action":"later"}"#, "http://h:1").is_err());
    let cross = parse_sync_response(
        &format!(
            r#"{{"action":"install","buildId":"b","path":"http://evil/dl/b/x.exe","sha256":"{}"}}"#,
            "a".repeat(64)
        )
        .into_bytes(),
        "http://h:1",
    );
    assert_eq!(cross.unwrap_err().code, "CrossOriginPlan");
}

#[test]
fn installed_build_id_requires_all_conditions() {
    let runtime = RuntimeState {
        port: 5000,
        instance_id: "inst".into(),
        pid: Some(42),
    };
    let good = LocalDaemonStatus {
        status: "ok".into(),
        instance_id: Some("inst".into()),
        build_id: Some("b1".into()),
        register_state: Some("registered".into()),
    };
    assert_eq!(healthy_build_id(&good, &runtime), Some("b1".into()));
    let mut retrying = good.clone();
    retrying.register_state = Some("retrying".into());
    assert_eq!(healthy_build_id(&retrying, &runtime), None);
    let mut stale = good.clone();
    stale.instance_id = Some("other".into());
    assert_eq!(healthy_build_id(&stale, &runtime), None);
    let mut no_build = good.clone();
    no_build.build_id = None;
    assert_eq!(healthy_build_id(&no_build, &runtime), None);
    let mut not_ok = good.clone();
    not_ok.status = "starting".into();
    assert_eq!(healthy_build_id(&not_ok, &runtime), None);
}

#[test]
fn stable_health_requires_a_continuous_window() {
    let mut gate = StableHealth::new(0, 10, 100);
    assert_eq!(gate.observe(0, true), HealthGate::Pending);
    assert_eq!(gate.observe(5, true), HealthGate::Pending);
    // 一次失败重置稳定起点
    assert_eq!(gate.observe(6, false), HealthGate::Pending);
    assert_eq!(gate.observe(7, true), HealthGate::Pending);
    assert_eq!(gate.observe(16, true), HealthGate::Pending);
    assert_eq!(gate.observe(17, true), HealthGate::Passed);
}

#[test]
fn stable_health_times_out() {
    let mut gate = StableHealth::new(0, 10, 20);
    assert_eq!(gate.observe(0, false), HealthGate::Pending);
    assert_eq!(gate.observe(30, false), HealthGate::TimedOut);
}

#[test]
fn recovery_state_machine() {
    assert_eq!(
        decide_recovery(false, true),
        RecoveryDecision::NoPendingUpgrade
    );
    assert_eq!(
        decide_recovery(false, false),
        RecoveryDecision::NoPendingUpgrade
    );
    assert_eq!(
        decide_recovery(true, true),
        RecoveryDecision::CommitStaleBackup
    );
    assert_eq!(
        decide_recovery(true, false),
        RecoveryDecision::RollbackPendingUpgrade
    );
}

#[test]
fn stale_upgrade_entries_are_detected() {
    assert!(is_stale_upgrade_entry(".beecodeai-upgrade-123.d"));
    assert!(is_stale_upgrade_entry(
        ".beecodeai-upgrade-123-beecodeai-windows-x64.exe"
    ));
    assert!(!is_stale_upgrade_entry("beecodeai.exe"));
    assert!(!is_stale_upgrade_entry("beecodeai.exe.bak"));
}

#[test]
fn inspect_parses_windows_task_definition() {
    let json = format!(
        r#"{{"buildId":"b2","service":{{"kind":"windows","name":"BeeCodeAI Daemon v6","path":"BeeCodeAI Daemon v6","content":"script","definition":{{"taskName":"BeeCodeAI Daemon v6","desktopExecutablePath":"C:/Users/u/AppData/Local/BeeCodeAI/beecodeai-desktop.exe","arguments":"supervise-daemon","workingDirectory":"C:/Users/u/AppData/Local/BeeCodeAI","runLevel":"Limited"}}}}}}"#
    );
    let parsed = parse_inspect(json.as_bytes()).expect("valid inspect");
    assert_eq!(parsed.build_id, "b2");
    assert_eq!(parsed.service.kind, "windows");
    assert_eq!(parsed.service.content, "script");
    let def = parsed.service.task_definition.expect("definition");
    assert_eq!(def.run_level, "Limited");
    // 契约关键点：路径必须解析出来，否则 same_task_definition 永远不相等，每次启动都重注册任务。
    assert_eq!(
        def.desktop_executable_path,
        "C:/Users/u/AppData/Local/BeeCodeAI/beecodeai-desktop.exe"
    );
    assert_eq!(def.arguments, "supervise-daemon");
}

#[test]
fn inspect_definition_matches_expected_task_after_explicit_string_compare() {
    // 用真实的 TS 输出形状（desktopExecutablePath + supervise-daemon）与期望定义比较，防止字段名再漂移。
    let json = r#"{"buildId":"b2","service":{"kind":"windows","name":"BeeCodeAI Daemon v6","path":"BeeCodeAI Daemon v6","content":"script","definition":{"taskName":"BeeCodeAI Daemon v6","desktopExecutablePath":"C:/Users/U/AppData/Local/BeeCodeAI/beecodeai-desktop.exe","arguments":"supervise-daemon","workingDirectory":"C:/Users/U/AppData/Local/BeeCodeAI","runLevel":"Limited","stopOnIdleEnd":false,"logonType":"Interactive","triggerAtLogon":true,"startWhenAvailable":true,"allowStartIfOnBatteries":true,"dontStopIfGoingOnBatteries":true,"executionTimeLimitZero":true,"restartCount":3,"restartIntervalMinutes":1,"repetitionIntervalMinutes":1,"description":"BeeCodeAI user daemon"}}}"#;
    let parsed = parse_inspect(json.as_bytes()).expect("valid inspect");
    let mut def = parsed.service.task_definition.expect("definition");
    // 生成器动态写入的用户字段不在结构化定义里，导出任务 XML 时才补上；这里按生产路径补。
    def.user_id = r"PC\user".into();
    def.trigger_user_id = r"PC\user".into();
    let expected = sample_definition();
    assert!(same_task_definition(
        &expected,
        &def,
        r"PC\user"
    ));
}

#[test]
fn real_windows_inspect_matches_its_exported_task_xml() {
    // fixture 来自 Windows 真机上真实 TS daemon inspect --json 输出（已脱敏机器名与用户名）：
    // definition 的 desktopExecutablePath 与 content 里的任务 XML 必须是同一份契约。
    let raw = include_str!("fixtures/inspect-windows.json");
    let parsed = parse_inspect(raw.as_bytes()).expect("valid inspect");
    assert_eq!(parsed.service.kind, "windows");
    let def = parsed.service.task_definition.expect("definition");
    assert!(
        !def.desktop_executable_path.is_empty(),
        "desktopExecutablePath 必须解析出来，否则 same_task_definition 永远不相等"
    );
    assert!(def
        .desktop_executable_path
        .ends_with("beecodeai-desktop.exe"));
    assert_eq!(def.arguments, "supervise-daemon");

    let current = parse_task_definition(parsed.service.content.as_bytes())
        .expect("valid task xml")
        .expect("task definition");
    assert_eq!(current.desktop_executable_path, def.desktop_executable_path);
    let user = current.user_id.clone();
    assert!(
        same_task_definition(&def, &current, &user),
        "inspect 定义与导出任务必须一致"
    );
}

fn sample_definition() -> TaskDefinition {
    TaskDefinition {
        task_name: "BeeCodeAI Daemon v6".into(),
        desktop_executable_path: "C:\\Users\\U\\AppData\\Local\\BeeCodeAI\\beecodeai-desktop.exe"
            .into(),
        arguments: "supervise-daemon".into(),
        working_directory: "C:\\Users\\U\\AppData\\Local\\BeeCodeAI".into(),
        run_level: "Limited".into(),
        stop_on_idle_end: false,
        logon_type: "Interactive".into(),
        trigger_at_logon: true,
        start_when_available: true,
        allow_start_if_on_batteries: true,
        dont_stop_if_going_on_batteries: true,
        execution_time_limit_zero: true,
        restart_count: 3,
        restart_interval_minutes: 1,
        repetition_interval_minutes: 1,
        description: "BeeCodeAI user daemon".into(),
        user_id: "PC\\user".into(),
        trigger_user_id: "PC\\user".into(),
    }
}

#[test]
fn task_definition_comparison_covers_generator_fields() {
    let expected = sample_definition();
    assert!(same_task_definition(
        &expected,
        &sample_definition(),
        "user"
    ));
    // 路径大小写/分隔符归一 + 用户名域前缀归一
    let mut normalized = sample_definition();
    normalized.desktop_executable_path =
        "c:/users/u/appdata/local/beecodeai/beecodeai-desktop.exe".into();
    normalized.working_directory = "c:/users/u/appdata/local/beecodeai".into();
    assert!(same_task_definition(&expected, &normalized, "USER"));

    let mutators: [fn(&mut TaskDefinition); 10] = [
        |d| d.arguments = "--other".into(),
        |d| d.run_level = "Highest".into(),
        |d| d.stop_on_idle_end = true,
        |d| d.logon_type = "Password".into(),
        |d| d.trigger_at_logon = false,
        |d| d.restart_count = 0,
        |d| d.execution_time_limit_zero = false,
        |d| d.description = "other".into(),
        |d| d.user_id = "OTHER\\someone".into(),
        |d| d.user_id = String::new(),
    ];
    for mutate in mutators {
        let mut changed = sample_definition();
        mutate(&mut changed);
        assert!(!same_task_definition(&expected, &changed, "user"));
    }
    // 缺失字段取默认值，比较自然判为需要重注册。
    let parsed = parse_task_definition(b"<Task><Settings></Settings></Task>")
        .unwrap()
        .expect("definition");
    assert!(!same_task_definition(&expected, &parsed, "user"));
}

#[test]
fn decode_scheduled_task_output_handles_bom_variants() {
    let xml = "<Task><Settings><Enabled>true</Enabled></Settings></Task>";
    // 管道/重定向：UTF-8 无 BOM。
    assert_eq!(decode_scheduled_task_output(xml.as_bytes()), xml);
    // UTF-8 带 BOM。
    let mut utf8_bom = vec![0xEF, 0xBB, 0xBF];
    utf8_bom.extend_from_slice(xml.as_bytes());
    assert_eq!(decode_scheduled_task_output(&utf8_bom), xml);
    // 桌面/PowerShell：UTF-16LE 带 BOM。
    let mut utf16le = vec![0xFF, 0xFE];
    for unit in xml.encode_utf16() {
        utf16le.extend_from_slice(&unit.to_le_bytes());
    }
    assert_eq!(decode_scheduled_task_output(&utf16le), xml);
    // UTF-16BE 带 BOM。
    let mut utf16be = vec![0xFE, 0xFF];
    for unit in xml.encode_utf16() {
        utf16be.extend_from_slice(&unit.to_be_bytes());
    }
    assert_eq!(decode_scheduled_task_output(&utf16be), xml);
}

/// 与 `sample_definition` 字段一一对应的已注册 Task XML。
fn sample_task_xml() -> &'static str {
    concat!(
        "<Task version=\"1.2\" xmlns=\"http://schemas.microsoft.com/windows/2004/02/mit/task\">",
        "<RegistrationInfo><Description>BeeCodeAI user daemon</Description>",
        "<URI>\\BeeCodeAI Daemon v6</URI></RegistrationInfo>",
        "<Triggers><LogonTrigger><UserId>PC\\user</UserId></LogonTrigger>",
        // 注册后 Task Scheduler 回写的周期触发器形态（LogonTrigger 内的 Enabled 已被丢弃）。
        "<TimeTrigger><StartBoundary>2020-01-01T00:00:00</StartBoundary>",
        "<Repetition><Interval>PT1M</Interval></Repetition></TimeTrigger></Triggers>",
        "<Principals><Principal id=\"Author\">",
        "<UserId>PC\\user</UserId>",
        "<LogonType>InteractiveToken</LogonType>",
        "<RunLevel>LeastPrivilege</RunLevel>",
        "</Principal></Principals>",
        "<Settings><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
        "<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
        "<StartWhenAvailable>true</StartWhenAvailable>",
        "<IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd></IdleSettings>",
        "<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
        "<RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure>",
        "</Settings>",
        "<Actions><Exec><Command>C:\\Users\\U\\AppData\\Local\\BeeCodeAI\\beecodeai-desktop.exe</Command>",
        "<Arguments>supervise-daemon</Arguments>",
        "<WorkingDirectory>C:\\Users\\U\\AppData\\Local\\BeeCodeAI</WorkingDirectory>",
        "</Exec></Actions></Task>"
    )
}

#[test]
fn parse_task_definition_extracts_schtasks_xml_fields() {
    let parsed = parse_task_definition(sample_task_xml().as_bytes())
        .unwrap()
        .expect("definition");
    assert_eq!(parsed.task_name, "BeeCodeAI Daemon v6");
    assert_eq!(
        parsed.desktop_executable_path,
        "C:\\Users\\U\\AppData\\Local\\BeeCodeAI\\beecodeai-desktop.exe"
    );
    assert_eq!(parsed.arguments, "supervise-daemon");
    assert_eq!(
        parsed.working_directory,
        "C:\\Users\\U\\AppData\\Local\\BeeCodeAI"
    );
    assert_eq!(parsed.run_level, "Limited");
    assert!(!parsed.stop_on_idle_end);
    assert_eq!(parsed.logon_type, "Interactive");
    assert!(parsed.trigger_at_logon);
    assert!(parsed.start_when_available);
    assert!(parsed.allow_start_if_on_batteries);
    assert!(parsed.dont_stop_if_going_on_batteries);
    assert!(parsed.execution_time_limit_zero);
    assert_eq!(parsed.restart_count, 3);
    assert_eq!(parsed.restart_interval_minutes, 1);
    assert_eq!(parsed.repetition_interval_minutes, 1);
    assert_eq!(parsed.description, "BeeCodeAI user daemon");
    assert_eq!(parsed.user_id, "PC\\user");
    assert_eq!(parsed.trigger_user_id, "PC\\user");
}

#[test]
fn parsed_schtasks_xml_matches_generator_definition() {
    let parsed = parse_task_definition(sample_task_xml().as_bytes())
        .unwrap()
        .expect("definition");
    assert!(same_task_definition(
        &sample_definition(),
        &parsed,
        "user"
    ));
}

#[test]
fn missing_periodic_trigger_is_treated_as_stale() {
    // 老版本注册的任务没有 TimeTrigger：必须判为不一致，否则升级后永远不会重注册，
    // 周期触发就上不去，掉线依然不自愈。
    let without_periodic = sample_task_xml().replace(
        concat!(
            "<TimeTrigger><StartBoundary>2020-01-01T00:00:00</StartBoundary>",
            "<Repetition><Interval>PT1M</Interval></Repetition></TimeTrigger>"
        ),
        "",
    );
    let parsed = parse_task_definition(without_periodic.as_bytes())
        .unwrap()
        .expect("definition");
    assert_eq!(parsed.repetition_interval_minutes, 0);
    assert!(!same_task_definition(
        &sample_definition(),
        &parsed,
        "user"
    ));
}

#[test]
fn parse_task_definition_returns_none_without_task_root() {
    assert_eq!(parse_task_definition(b"").unwrap(), None);
    assert_eq!(
        parse_task_definition(b"ERROR: The system cannot find the file specified.").unwrap(),
        None
    );
}

#[test]
fn parse_task_definition_survives_missing_fields_with_defaults() {
    let parsed = parse_task_definition(b"<Task><Settings></Settings></Task>")
        .unwrap()
        .expect("definition");
    assert_eq!(parsed.run_level, "");
    assert_eq!(parsed.restart_count, 0);
    assert_eq!(parsed.restart_interval_minutes, 0);
    assert!(!parsed.trigger_at_logon);
}

#[test]
fn parse_task_definition_decodes_xml_entities() {
    let xml =
        "<Task><Actions><Exec><Command>C:\\A&amp;B\\x&lt;y&gt;.exe</Command></Exec></Actions></Task>";
    let parsed = parse_task_definition(xml.as_bytes())
        .unwrap()
        .expect("definition");
    assert_eq!(parsed.desktop_executable_path, "C:\\A&B\\x<y>.exe");
}

#[test]
fn package_daemon_refresh_follows_package_build_even_on_downgrade() {
    let newer = "20261025093751-60f0ce039c17";
    let older = "20261017161938-d1b0a657fefd";
    // 包内更新：替换
    assert_eq!(
        decide_package_daemon_refresh(Some(newer), Some(older)),
        PackageDaemonDecision::Refresh
    );
    // 包内更旧（装旧版 APP）：同样替换，允许降级
    assert_eq!(
        decide_package_daemon_refresh(Some(older), Some(newer)),
        PackageDaemonDecision::Refresh
    );
    // 相同：不动
    assert_eq!(
        decide_package_daemon_refresh(Some(newer), Some(newer)),
        PackageDaemonDecision::Aligned
    );
    // 同 commit 重建（只差时间戳）：仍按包内为准
    assert_eq!(
        decide_package_daemon_refresh(
            Some("20261026000000-60f0ce039c17"),
            Some("20261025093751-60f0ce039c17")
        ),
        PackageDaemonDecision::Refresh
    );
    // 任一侧读不出/开发构建/格式不认识：不动
    assert_eq!(
        decide_package_daemon_refresh(None, Some(newer)),
        PackageDaemonDecision::Unreadable
    );
    assert_eq!(
        decide_package_daemon_refresh(Some(newer), None),
        PackageDaemonDecision::Unreadable
    );
    assert_eq!(
        decide_package_daemon_refresh(Some("开发构建"), Some(newer)),
        PackageDaemonDecision::Unreadable
    );
    assert_eq!(
        decide_package_daemon_refresh(Some(newer), Some("开发构建")),
        PackageDaemonDecision::Unreadable
    );
    assert_eq!(
        decide_package_daemon_refresh(Some("2026102509375-x"), Some(newer)),
        PackageDaemonDecision::Unreadable
    );
}

#[test]
fn runtime_state_keeps_pid_when_present() {
    let state = parse_runtime_state(r#"{"port":5000,"instanceId":"i","pid":1234,"buildId":"b"}"#)
        .expect("valid runtime state");
    assert_eq!(state.pid, Some(1234));
    let legacy =
        parse_runtime_state(r#"{"port":5000,"instanceId":"i"}"#).expect("legacy runtime state");
    assert_eq!(legacy.pid, None);
}
