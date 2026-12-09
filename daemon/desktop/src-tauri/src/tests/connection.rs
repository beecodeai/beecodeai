//! 连接选择与部署路径解析的用例。
//!
//! 来源：拆分前的 `src/tests.rs` 第 211–312 行，逐行搬移，未改断言。

use std::path::Path;

use super::{unique_dir, valid_token};

#[test]
fn deployment_from_data_root_matches_ts_pattern() {
    use crate::desktop::connection::deployment_from_data_root;
    assert_eq!(
        deployment_from_data_root(Path::new("/home/u/.beecodeai-v6")).unwrap(),
        "v6"
    );
    assert_eq!(
        deployment_from_data_root(Path::new("/home/u/.beecodeai-my-deploy")).unwrap(),
        "my-deploy"
    );
    assert!(deployment_from_data_root(Path::new("/home/u/other")).is_err());
    assert!(deployment_from_data_root(Path::new("/home/u/.beecodeai-Bad Code")).is_err());
    assert!(deployment_from_data_root(Path::new("/home/u/.beecodeai-")).is_err());
}


#[test]
fn connection_prefers_valid_root_copy() {
    use crate::desktop::connection::{resolve_connection_from, resolve_desktop_paths};
    let root_dir = unique_dir("root-first");
    let data_root = root_dir.join(".beecodeai-shadowtest");
    std::fs::create_dir_all(&data_root).unwrap();
    let paths = resolve_desktop_paths(&data_root).unwrap();
    // 用 serde_json 构造，避免 Windows 路径反斜杠变成非法 JSON 转义。
    let root_config = serde_json::json!({
        "serverUrl": "http://127.0.0.1:1234",
        "computerId": 1,
        "computerToken": valid_token(1),
        "deployment": "shadowtest",
        "dataRoot": paths.data_root.display().to_string(),
    })
    .to_string();
    std::fs::write(
        root_dir.join("beecodeai-desktop-shadowtest.json"),
        root_config,
    )
    .unwrap();
    let resolved = resolve_connection_from(&paths, &root_dir).expect("root config");
    assert_eq!(resolved.source, "root");
    assert_eq!(resolved.connection.computer_id, 1);
    let _ = std::fs::remove_dir_all(&root_dir);
}


#[test]
fn connection_falls_back_to_user_config_when_root_missing() {
    use crate::desktop::connection::{resolve_connection_from, resolve_desktop_paths};
    let root_dir = unique_dir("user-fallback");
    let data_root = root_dir.join(".beecodeai-shadowtest");
    std::fs::create_dir_all(&data_root).unwrap();
    let paths = resolve_desktop_paths(&data_root).unwrap();
    std::fs::write(
        paths.user_config_path.clone(),
        format!(
            r#"{{"serverUrl":"http://127.0.0.1:1234","computerId":1,"computerToken":"{}"}}"#,
            valid_token(1)
        ),
    )
    .unwrap();
    let resolved = resolve_connection_from(&paths, &root_dir).expect("user config");
    assert_eq!(resolved.source, "user");
    let _ = std::fs::remove_dir_all(&root_dir);
}


#[test]
fn connection_rejects_root_mismatch_without_falling_back() {
    use crate::desktop::connection::{resolve_connection_from, resolve_desktop_paths};
    let root_dir = unique_dir("root-mismatch");
    let data_root = root_dir.join(".beecodeai-shadowtest");
    std::fs::create_dir_all(&data_root).unwrap();
    let paths = resolve_desktop_paths(&data_root).unwrap();
    // root 副本存在但不属于本 data-root；同时给出合法 user config，仍必须失败、不回落。
    std::fs::write(
        root_dir.join("beecodeai-desktop-shadowtest.json"),
        format!(
            r#"{{"serverUrl":"http://127.0.0.1:1234","computerId":1,"computerToken":"{}","deployment":"other","dataRoot":"/tmp/.beecodeai-other"}}"#,
            valid_token(1)
        ),
    )
    .unwrap();
    std::fs::write(
        paths.user_config_path.clone(),
        format!(
            r#"{{"serverUrl":"http://127.0.0.1:1234","computerId":1,"computerToken":"{}"}}"#,
            valid_token(1)
        ),
    )
    .unwrap();
    assert!(resolve_connection_from(&paths, &root_dir).is_err());
    let _ = std::fs::remove_dir_all(&root_dir);
}


#[test]
fn connection_rejects_missing_both() {
    use crate::desktop::connection::{resolve_connection_from, resolve_desktop_paths};
    let root_dir = unique_dir("both-missing");
    let data_root = root_dir.join(".beecodeai-shadowtest");
    std::fs::create_dir_all(&data_root).unwrap();
    let paths = resolve_desktop_paths(&data_root).unwrap();
    assert!(resolve_connection_from(&paths, &root_dir).is_err());
    let _ = std::fs::remove_dir_all(&root_dir);
}
