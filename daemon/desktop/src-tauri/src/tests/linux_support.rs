//! Linux 服务/升级用例的共用助手（token、账号、连接、sha256）。
//!
//! 来源：拆分前的 `src/tests.rs` 第 645–744 区间 行，逐行搬移，未改断言。

#![allow(dead_code)]


use beecodeai_desktop_protocol::DesktopConnection;



use crate::desktop::heal::InstallAccount;






pub(super) fn token() -> String {
    format!("1.{}", "A".repeat(43))
}


pub(super) fn account() -> InstallAccount {
    InstallAccount {
        user: "tester".to_owned(),
        uid: unsafe { libc::geteuid() },
        gid: unsafe { libc::getegid() },
        home: "/tmp".to_owned(),
    }
}


pub(super) fn connection() -> DesktopConnection {
    DesktopConnection {
        server_url: "http://127.0.0.1:9630".to_owned(),
        computer_id: 1,
        computer_token: token(),
    }
}


pub(super) fn sha256_hex(payload: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(payload);
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

// ── 服务定义合并 ──────────────────────────────────────────────
