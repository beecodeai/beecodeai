//! Linux 升级 apply/recover 与同步读体失败的用例（8 个）。
//!
//! 来源：拆分前的 `src/tests.rs` 第 890–1224 区间 行，逐行搬移，未改断言。

use std::path::{Path, PathBuf};
use std::time::Duration;
use std::sync::{Arc, Mutex};
use crate::desktop::http::{Transport, TransportError};
use beecodeai_desktop_protocol::{
    InspectResult, InstallPlan, ServiceInspection,
};
use crate::desktop::upgrade::{DaemonUpgrader, UpgradePlatform};

use super::linux_support::{account, connection, sha256_hex};

struct FakePlatform {
    version: Mutex<String>,
    inspect: Mutex<InspectResult>,
    service_path: String,
    restarts: Mutex<Vec<String>>,
    reloads: Mutex<u32>,
    clock: Mutex<u64>,
}


impl FakePlatform {
    fn new(version: &str, inspect_build_id: &str, service_path: &str) -> Self {
        Self {
            version: Mutex::new(version.to_owned()),
            inspect: Mutex::new(InspectResult {
                build_id: inspect_build_id.to_owned(),
                service: ServiceInspection {
                    kind: "systemd".to_owned(),
                    name: "beecodeai-daemon-shadowtest".to_owned(),
                    path: service_path.to_owned(),
                    content: "[Service]\nEnvironment=BEECODEAI_ENV=shadowtest\n".to_owned(),
                    task_definition: None,
                },
            }),
            service_path: service_path.to_owned(),
            restarts: Mutex::new(Vec::new()),
            reloads: Mutex::new(0),
            clock: Mutex::new(0),
        }
    }
}


impl UpgradePlatform for FakePlatform {
    fn run_version(&self, _executable: &Path) -> Result<String, crate::desktop::RunError> {
        Ok(self.version.lock().unwrap().clone())
    }
    fn run_inspect(
        &self,
        _executable: &Path,
        _data_root: &Path,
    ) -> Result<InspectResult, crate::desktop::RunError> {
        Ok(self.inspect.lock().unwrap().clone())
    }
    fn prepare_candidate(&self, _executable: &Path) -> Result<(), crate::desktop::RunError> {
        Ok(())
    }
    fn reload_service(&self) -> Result<(), crate::desktop::RunError> {
        *self.reloads.lock().unwrap() += 1;
        Ok(())
    }
    fn restart_service(&self, service_name: &str) -> Result<(), crate::desktop::RunError> {
        self.restarts.lock().unwrap().push(service_name.to_owned());
        Ok(())
    }
    fn service_definition_path(&self, _deployment: &str) -> String {
        self.service_path.clone()
    }
    fn service_name(&self, _deployment: &str) -> String {
        "beecodeai-daemon-shadowtest".to_owned()
    }
    fn now(&self) -> u64 {
        let mut clock = self.clock.lock().unwrap();
        *clock += 1500;
        *clock
    }
    fn sleep(&self, ms: u64) {
        let mut clock = self.clock.lock().unwrap();
        *clock += ms;
    }
}


struct HealthyTransport {
    build_id: Mutex<String>,
    payload: Mutex<Option<(String, Vec<u8>)>>,
}


impl HealthyTransport {
    fn new(build_id: &str, sha256: &str, payload: Vec<u8>) -> Self {
        Self {
            build_id: Mutex::new(build_id.to_owned()),
            payload: Mutex::new(Some((sha256.to_owned(), payload))),
        }
    }
}


impl Transport for HealthyTransport {
    fn get(&self, _url: &str, _timeout: Duration) -> Result<(u16, String), TransportError> {
        let build_id = self.build_id.lock().unwrap().clone();
        Ok((
            200,
            format!(
                r#"{{"status":"ok","instanceId":"i1","buildId":"{build_id}","computerControl":{{"register":{{"state":"registered"}}}}}}"#
            ),
        ))
    }
    fn post_json(
        &self,
        _url: &str,
        _authorization: &str,
        _body: &str,
        _timeout: Duration,
    ) -> Result<(u16, String), TransportError> {
        Err(TransportError::connect("unexpected POST"))
    }
    fn download(
        &self,
        _url: &str,
        destination: &Path,
        _timeout: Duration,
    ) -> Result<String, TransportError> {
        let (sha256, payload) = self
            .payload
            .lock()
            .unwrap()
            .take()
            .ok_or_else(|| TransportError::connect("no scripted payload"))?;
        std::fs::write(destination, payload)
            .map_err(|error| TransportError::connect(error.to_string()))?;
        Ok(sha256)
    }
}


struct Fixture {
    root_dir: PathBuf,
    data_root: PathBuf,
    binary: PathBuf,
    service_path: PathBuf,
    plan: InstallPlan,
    payload: Vec<u8>,
}


fn fixture(name: &str, plan_sha256: Option<String>) -> Fixture {
    let root_dir = super::unique_dir(name);
    let data_root = root_dir.join(".beecodeai-shadowtest");
    let bin_dir = data_root.join("bin");
    std::fs::create_dir_all(&bin_dir).unwrap();
    let binary = bin_dir.join("beecodeai");
    std::fs::write(&binary, b"old").unwrap();
    std::fs::write(
        data_root.join("daemon.runtime.json"),
        r#"{"port":1234,"instanceId":"i1","buildId":"old"}"#,
    )
    .unwrap();
    let service_path = root_dir.join("beecodeai-daemon-shadowtest.service");
    let payload = b"new-binary".to_vec();
    let plan = InstallPlan {
        build_id: "b2".to_owned(),
        path: "/dl/beecodeai-linux-x64.tar.gz".to_owned(),
        url: "http://127.0.0.1:9630/dl/beecodeai-linux-x64.tar.gz".to_owned(),
        sha256: plan_sha256.unwrap_or_else(|| sha256_hex(&payload)),
    };
    Fixture {
        root_dir,
        data_root,
        binary,
        service_path,
        plan,
        payload,
    }
}


fn build_upgrader(
    fixture: &Fixture,
    inspect_build_id: &str,
    transport: Arc<dyn Transport>,
) -> (DaemonUpgrader, Arc<FakePlatform>) {
    let fake = Arc::new(FakePlatform::new(
        "b2",
        inspect_build_id,
        fixture.service_path.to_str().unwrap(),
    ));
    let platform: Arc<dyn UpgradePlatform> = fake.clone();
    let upgrader = DaemonUpgrader::new(
        fixture.data_root.clone(),
        fixture.binary.clone(),
        "shadowtest".to_owned(),
        account(),
        transport,
        platform,
    );
    (upgrader, fake)
}


#[test]
fn apply_replaces_binary_updates_definition_and_commits() {
    let f = fixture("apply-ok", None);
    let transport: Arc<dyn Transport> = Arc::new(HealthyTransport::new(
        "b2",
        &f.plan.sha256,
        f.payload.clone(),
    ));
    let (upgrader, fake) = build_upgrader(&f, "b2", transport);
    let outcome = upgrader.apply(&f.plan);
    assert!(outcome.ok, "apply failed: {outcome:?}");
    assert_eq!(std::fs::read(&f.binary).unwrap(), b"new-binary");
    assert!(!Path::new(&format!("{}.bak", f.binary.display())).exists());
    assert!(f.service_path.exists());
    assert_eq!(
        *fake.restarts.lock().unwrap(),
        vec!["beecodeai-daemon-shadowtest".to_owned()]
    );
    assert_eq!(*fake.reloads.lock().unwrap(), 1);
    let _ = std::fs::remove_dir_all(&f.root_dir);
}


#[test]
fn apply_rejects_checksum_mismatch_without_touching_install() {
    let f = fixture("apply-checksum", Some("0".repeat(64)));
    let transport: Arc<dyn Transport> = Arc::new(HealthyTransport::new(
        "b2",
        &sha256_hex(&f.payload),
        f.payload.clone(),
    ));
    let (upgrader, _) = build_upgrader(&f, "b2", transport);
    let outcome = upgrader.apply(&f.plan);
    assert!(!outcome.ok);
    assert_eq!(outcome.code.as_deref(), Some("ChecksumMismatch"));
    assert_eq!(std::fs::read(&f.binary).unwrap(), b"old");
    assert!(!Path::new(&format!("{}.bak", f.binary.display())).exists());
    let _ = std::fs::remove_dir_all(&f.root_dir);
}


#[test]
fn apply_rolls_back_when_inspect_build_id_mismatches() {
    let f = fixture("apply-rollback", None);
    let transport: Arc<dyn Transport> = Arc::new(HealthyTransport::new(
        "b2",
        &f.plan.sha256,
        f.payload.clone(),
    ));
    let (upgrader, _) = build_upgrader(&f, "bX", transport);
    let outcome = upgrader.apply(&f.plan);
    assert!(!outcome.ok);
    assert_eq!(outcome.code.as_deref(), Some("VersionMismatch"));
    assert!(outcome.rolled_back);
    assert_eq!(std::fs::read(&f.binary).unwrap(), b"old");
    assert!(!Path::new(&format!("{}.bak", f.binary.display())).exists());
    let _ = std::fs::remove_dir_all(&f.root_dir);
}


#[test]
fn recover_commits_when_backup_is_already_healthy() {
    let f = fixture("recover-healthy", None);
    std::fs::write(format!("{}.bak", f.binary.display()), b"old").unwrap();
    let transport: Arc<dyn Transport> = Arc::new(HealthyTransport::new("b2", "", Vec::new()));
    let (upgrader, _) = build_upgrader(&f, "b2", transport);
    let outcome = upgrader.recover();
    assert!(outcome.present && outcome.healthy && !outcome.rolled_back);
    assert!(!Path::new(&format!("{}.bak", f.binary.display())).exists());
    let _ = std::fs::remove_dir_all(&f.root_dir);
}


#[test]
fn recover_rolls_back_when_backup_is_unhealthy() {
    let f = fixture("recover-unhealthy", None);
    std::fs::write(format!("{}.bak", f.binary.display()), b"old").unwrap();
    std::fs::write(&f.binary, b"new-broken").unwrap();
    // ScriptedTransport.get 返回 Err → 探针不可达 → 门禁不健康。
    let transport: Arc<dyn Transport> = Arc::new(super::ScriptedTransport::new(Vec::new()));
    let (upgrader, _) = build_upgrader(&f, "b2", transport);
    let outcome = upgrader.recover();
    assert!(outcome.present && !outcome.healthy && outcome.rolled_back);
    assert_eq!(std::fs::read(&f.binary).unwrap(), b"old");
    assert!(!Path::new(&format!("{}.bak", f.binary.display())).exists());
    let _ = std::fs::remove_dir_all(&f.root_dir);
}


#[test]
fn recover_does_nothing_without_backup() {
    let f = fixture("recover-none", None);
    let transport: Arc<dyn Transport> = Arc::new(HealthyTransport::new("b2", "", Vec::new()));
    let (upgrader, _) = build_upgrader(&f, "b2", transport);
    let outcome = upgrader.recover();
    assert!(!outcome.present);
    let _ = std::fs::remove_dir_all(&f.root_dir);
}

// ── §5 第 6 项：sync 分类 ─────────────────────────────────────


#[test]
fn sync_2xx_read_body_failure_is_non_retriable_contract_error() {
    use crate::desktop::sync::post_desktop_sync;
    use beecodeai_desktop_protocol::{DesktopSyncRequest, SyncStatus};
    let transport = super::ScriptedTransport::new(vec![super::Scripted::ReadBody(
        200,
        "read body timeout".to_owned(),
    )]);
    let request = DesktopSyncRequest::new(None, SyncStatus::Ok, None);
    let attempt = post_desktop_sync(&transport, &connection(), request);
    assert_eq!(attempt.attempts, 1);
    let error = attempt.outcome.expect_err("contract error");
    assert_eq!(error.code, "InvalidEndpointResponse");
}


#[test]
fn sync_non_2xx_read_body_failure_is_retriable_by_status() {
    use crate::desktop::sync::post_desktop_sync;
    use beecodeai_desktop_protocol::{DesktopSyncRequest, SyncOutcome, SyncStatus};
    let transport = super::ScriptedTransport::new(vec![
        super::Scripted::ReadBody(503, "read body failed".to_owned()),
        super::Scripted::Response(200, r#"{"action":"none"}"#.to_owned()),
    ]);
    let request = DesktopSyncRequest::new(None, SyncStatus::Ok, None);
    let attempt = post_desktop_sync(&transport, &connection(), request);
    assert_eq!(attempt.attempts, 2);
    assert!(matches!(attempt.outcome, Ok(SyncOutcome::None)));
}
