//! 跨平台纯函数：从 source 环境构造 Windows child environment block（UTF-16）。
//! 放在 host 下而非 windows_desktop，便于在 Linux 单测覆盖端口过滤与 host 注入（P3）。

/// 从给定环境构造 child environment block：保留调用方 PATH 等，但过滤掉所有
/// 端口来源（PORT / BEECODEAI_PORT），使 Daemon 由 OS 随机分配端口。
pub fn environment_block_from(
    owner_pid: Option<u32>,
    source: &[(String, String)],
    deployment: &str,
    host_binary: Option<&str>,
    host_elevated: Option<bool>,
) -> Vec<u16> {
    let mut values: Vec<String> = source
        .iter()
        .filter(|(key, _)| {
            !key.eq_ignore_ascii_case("BEECODEAI_ENV")
                && !key.eq_ignore_ascii_case("PORT")
                && !key.eq_ignore_ascii_case("BEECODEAI_PORT")
                && !key.eq_ignore_ascii_case("BEECODEAI_WORKER_OWNER_PID")
                && !key.eq_ignore_ascii_case("BEECODEAI_DESKTOP_ELEVATED")
        })
        .map(|(key, value)| format!("{key}={value}"))
        .collect();
    values.push(format!("BEECODEAI_ENV={deployment}"));
    if let Some(host) = host_binary.filter(|value| !value.is_empty()) {
        values.push(format!("BEECODEAI_DESKTOP_BINARY={host}"));
    }
    if let Some(pid) = owner_pid {
        values.push(format!("BEECODEAI_WORKER_OWNER_PID={pid}"));
    }
    if let Some(elevated) = host_elevated {
        values.push(format!(
            "BEECODEAI_DESKTOP_ELEVATED={}",
            if elevated { 1 } else { 0 }
        ));
    }
    values
        .sort_unstable_by(|left, right| left.to_ascii_uppercase().cmp(&right.to_ascii_uppercase()));
    let mut result = values.join("\0").encode_utf16().collect::<Vec<_>>();
    result.extend([0, 0]);
    result
}

#[cfg(test)]
mod tests {
    use super::environment_block_from;

    #[test]
    fn drops_port_overrides_and_injects_env_and_host_binary() {
        let source = vec![
            ("PATH".to_owned(), "/usr/bin".to_owned()),
            ("PORT".to_owned(), "9690".to_owned()),
            ("BEECODEAI_PORT".to_owned(), "9690".to_owned()),
            ("BEECODEAI_ENV".to_owned(), "development".to_owned()),
            ("BEECODEAI_WORKER_OWNER_PID".to_owned(), "999".to_owned()),
        ];
        let block = environment_block_from(
            Some(123),
            &source,
            "v6",
            Some("C:\\host\\beecodeai-desktop.exe"),
            Some(true),
        );
        let text = String::from_utf16(&block).expect("environment block must be valid UTF-16");
        assert!(text.contains("PATH=/usr/bin"));
        assert!(text.contains("BEECODEAI_ENV=v6"));
        assert!(text.contains("BEECODEAI_DESKTOP_BINARY=C:\\host\\beecodeai-desktop.exe"));
        assert!(text.contains("BEECODEAI_WORKER_OWNER_PID=123"));
        assert!(text.contains("BEECODEAI_DESKTOP_ELEVATED=1"));
        assert!(!text.contains("PORT="));
        assert!(!text.contains("BEECODEAI_PORT="));
        assert!(!text.contains("BEECODEAI_WORKER_OWNER_PID=999"));
    }
}
