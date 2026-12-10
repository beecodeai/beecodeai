//! 局域网共享的单元测试。
//!
//! 来源：拆分前的 `gui/sharing.rs` 第 964–1064 行，逐行搬移，未改行为。

use super::*;

fn environment(
    listeners: Vec<PortListener>,
    proxies: Vec<ProxyEntry>,
    rule_ports: Vec<u16>,
) -> PortEnvironment {
    let mut by_port = std::collections::BTreeMap::new();
    for item in listeners {
        by_port.entry(item.port).or_insert_with(Vec::new).push(item);
    }
    PortEnvironment {
        listeners: by_port,
        proxies,
        rule_ports,
        record_port: None,
    }
}

fn listener(port: u16, address: &str, pid: u32) -> PortListener {
    PortListener {
        port,
        address: address.to_owned(),
        pid,
    }
}

fn proxy(port: u16, target_port: u16) -> ProxyEntry {
    ProxyEntry {
        listen_port: port,
        target_address: "127.0.0.1".to_owned(),
        target_port,
    }
}

#[test]
fn explicit_port_takes_over_own_rule_but_rejects_foreign() {
    // 本部署上一轮的转发（本部署规则名 + 监听归 iphlpsvc + 目标指向本机服务端）：重复执行要接管。
    let own = environment(
        vec![listener(9545, "0.0.0.0", 10)],
        vec![proxy(9545, 9630)],
        vec![9545],
    );
    let mut iphlpsvc = |_pid: u32| true;
    assert!(own.usable(9545, 9630, &mut iphlpsvc));

    // 别的程序在监听：显式端口要失败，不能把局域网流量转到它上面。
    let taken = environment(vec![listener(9545, "0.0.0.0", 10)], vec![], vec![]);
    let mut foreign = |_pid: u32| false;
    assert!(!taken.usable(9545, 9630, &mut foreign));

    // 别人的转发（目标不是本机服务端）：即使监听归 iphlpsvc 也不能接管。
    let other = environment(
        vec![listener(9545, "0.0.0.0", 10)],
        vec![proxy(9545, 19630)],
        vec![9545],
    );
    assert!(!other.usable(9545, 9630, &mut iphlpsvc));
}

#[test]
fn other_deployment_listener_is_not_ours() {
    // 同机另一个部署的共享：监听归 iphlpsvc、目标也指向同一个服务端，但没有本部署的规则名。
    // 端口选择必须跳过它，否则两个部署会抢同一个监听端口。
    let other_deployment = environment(
        vec![listener(9530, "0.0.0.0", 10)],
        vec![proxy(9530, 9630)],
        vec![],
    );
    let mut iphlpsvc = |_pid: u32| true;
    assert!(!other_deployment.usable(9530, 9630, &mut iphlpsvc));
}

#[test]
fn sidecar_record_keeps_own_port_usable_without_rule() {
    // 侧车还在、放行规则被删：端口仍然认得出是本部署的，重开时接管原端口而不是换一个。
    let mut environment = environment(
        vec![listener(9542, "0.0.0.0", 10)],
        vec![proxy(9542, 9630)],
        vec![],
    );
    let mut iphlpsvc = |_pid: u32| true;
    assert!(!environment.usable(9542, 9630, &mut iphlpsvc));
    environment.record_port = Some(9542);
    assert!(environment.usable(9542, 9630, &mut iphlpsvc));
}

#[test]
fn free_port_is_usable_but_server_port_is_never() {
    let free = environment(vec![], vec![], vec![]);
    let mut iphlpsvc = |_pid: u32| true;
    assert!(free.usable(9545, 9630, &mut iphlpsvc));
    // 共享监听端口不能等于服务端发布端口。
    assert!(!free.usable(9630, 9630, &mut iphlpsvc));
    // 只剩环回监听（如 wslrelay）也不算空：显式端口会被拒绝。
    let relay = environment(vec![listener(9545, "127.0.0.1", 20)], vec![], vec![9545]);
    assert!(!relay.usable(9545, 9630, &mut iphlpsvc));
}
