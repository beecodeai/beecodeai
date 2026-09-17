use super::*;

#[test]
fn computer_config_parses_canonical_fields() {
    let config = parse_computer_config(
        r#"{"serverUrl":"http://100.64.0.1:9630","computerId":7,"computerToken":"abc"}"#,
    )
    .expect("valid config");
    assert_eq!(config.server_url, "http://100.64.0.1:9630");
    assert_eq!(config.computer_id, 7);
    assert_eq!(config.computer_token, "abc");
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
        "http://host:9630/api/daemon/hostSync"
    );
    assert_eq!(
        sync_endpoint("https://host/prefix").unwrap(),
        "https://host/api/daemon/hostSync"
    );
}

#[test]
fn sync_body_only_carries_contract_fields() {
    let body = HostSyncRequest::new(Some("b1".into()), SyncStatus::Ok, None).to_body();
    assert_eq!(body, r#"{"installedBuildId":"b1","status":"ok"}"#);
    let failed = HostSyncRequest::new(None, SyncStatus::Failed, Some("boom".into())).to_body();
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
        r#"{{"buildId":"b2","service":{{"kind":"windows","name":"BeeCodeAI Daemon v6","path":"BeeCodeAI Daemon v6","content":"script","definition":{{"taskName":"BeeCodeAI Daemon v6","hostExecutablePath":"C:/Users/u/AppData/Local/BeeCodeAI/beecodeai-desktop.exe","arguments":"--daemon-host","workingDirectory":"C:/Users/u/AppData/Local/BeeCodeAI","runLevel":"Limited"}}}}}}"#
    );
    let parsed = parse_inspect(json.as_bytes()).expect("valid inspect");
    assert_eq!(parsed.build_id, "b2");
    assert_eq!(parsed.service.kind, "windows");
    assert_eq!(parsed.service.content, "script");
    let def = parsed.service.task_definition.expect("definition");
    assert_eq!(def.run_level, "Limited");
}

#[test]
fn task_definition_comparison_normalizes_windows_paths() {
    let expected = TaskDefinition {
        task_name: "BeeCodeAI Daemon v6".into(),
        host_executable_path: "C:\\Users\\U\\AppData\\Local\\BeeCodeAI\\beecodeai-desktop.exe"
            .into(),
        arguments: "--daemon-host".into(),
        working_directory: "C:\\Users\\U\\AppData\\Local\\BeeCodeAI".into(),
        run_level: "Limited".into(),
    };
    let same = TaskDefinition {
        host_executable_path: "c:/users/u/appdata/local/beecodeai/beecodeai-desktop.exe".into(),
        working_directory: "c:/users/u/appdata/local/beecodeai".into(),
        ..expected.clone()
    };
    assert!(same_task_definition(&expected, &same));
    let changed = TaskDefinition {
        arguments: "--other".into(),
        ..same.clone()
    };
    assert!(!same_task_definition(&expected, &changed));
    let changed_level = TaskDefinition {
        run_level: "Highest".into(),
        ..same
    };
    assert!(!same_task_definition(&expected, &changed_level));
}

#[test]
fn powershell_encoded_command_matches_known_vector() {
    assert_eq!(encode_powershell_command("echo"), "ZQBjAGgAbwA=");
}

#[test]
fn powershell_quote_escapes_single_quotes() {
    assert_eq!(powershell_quote("it's"), "it''s");
}

#[test]
fn parse_task_definition_handles_null_and_object() {
    assert_eq!(parse_task_definition(b"null").unwrap(), None);
    let parsed = parse_task_definition(
        br#"{"taskName":"BeeCodeAI Daemon v6","hostExecutablePath":"C:/x/beecodeai-desktop.exe","arguments":"--daemon-host","workingDirectory":"C:/x","runLevel":"Limited"}"#,
    )
    .unwrap()
    .expect("definition");
    assert_eq!(parsed.arguments, "--daemon-host");
    assert_eq!(parsed.run_level, "Limited");
    assert!(parse_task_definition(b"not json").is_err());
}
