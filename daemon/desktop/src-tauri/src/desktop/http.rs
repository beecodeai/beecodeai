use std::io::{Read, Write};
use std::path::Path;
use std::time::Duration;

/// transport 失败类别：区分「响应未到（连接/发送/读头）」与「响应已到但读 body 失败」。
/// 2xx + ReadBody 在 sync 调用层归为不可重试的合同错误（与 TS host-sync.ts 一致）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransportErrorKind {
    Connect,
    ReadBody,
}

#[derive(Debug, Clone)]
pub struct TransportError {
    pub kind: TransportErrorKind,
    /// 已知 HTTP 状态码（ReadBody 时来自已收到的响应头；Connect 时为 None）。
    pub status: Option<u16>,
    pub message: String,
}

impl TransportError {
    pub fn connect(message: impl Into<String>) -> Self {
        Self {
            kind: TransportErrorKind::Connect,
            status: None,
            message: message.into(),
        }
    }

    pub fn read_body(status: Option<u16>, message: impl Into<String>) -> Self {
        Self {
            kind: TransportErrorKind::ReadBody,
            status,
            message: message.into(),
        }
    }
}

/// 统一 HTTP transport：loopback 探针、desktop/sync 与升级下载共用。
pub trait Transport: Send + Sync {
    fn get(&self, url: &str, timeout: Duration) -> Result<(u16, String), TransportError>;
    fn post_json(
        &self,
        url: &str,
        authorization: &str,
        body: &str,
        timeout: Duration,
    ) -> Result<(u16, String), TransportError>;
    /// 下载到文件并流式计算 sha256（hex）；响应未到/读 body 失败按类别返回 TransportError。
    /// 仅 Linux 升级引擎下载候选包；macOS/Windows 暂未使用。
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    fn download(
        &self,
        url: &str,
        destination: &Path,
        timeout: Duration,
    ) -> Result<String, TransportError>;
}

/// 生产实现：ureq 2 + rustls（TLS 根由 ureq 默认的 webpki-roots 提供）。
pub struct UreqTransport;

impl UreqTransport {
    fn agent(timeout: Duration) -> ureq::Agent {
        ureq::AgentBuilder::new()
            // 不读 HTTP_PROXY/ALL_PROXY：loopback 探针与 desktop/sync 都不走代理。
            .try_proxy_from_env(false)
            // 整体超时（含读响应体）；connect/read/write 是逐阶段上限，不能替代整体预算。
            .timeout(timeout)
            .timeout_connect(timeout)
            .timeout_read(timeout)
            .timeout_write(timeout)
            .build()
    }
}

fn response_text(response: ureq::Response) -> Result<String, TransportError> {
    let status = response.status();
    // 读响应体超时/中断必须向上报错，不能吞成空 body（否则整体超时会被误当成合同错误）。
    response
        .into_string()
        .map_err(|error| TransportError::read_body(Some(status), error.to_string()))
}

impl Transport for UreqTransport {
    fn get(&self, url: &str, timeout: Duration) -> Result<(u16, String), TransportError> {
        match Self::agent(timeout).get(url).call() {
            Ok(response) => {
                let status = response.status();
                Ok((status, response_text(response)?))
            }
            Err(ureq::Error::Status(code, response)) => Ok((code, response_text(response)?)),
            Err(ureq::Error::Transport(error)) => Err(TransportError::connect(error.to_string())),
        }
    }

    fn post_json(
        &self,
        url: &str,
        authorization: &str,
        body: &str,
        timeout: Duration,
    ) -> Result<(u16, String), TransportError> {
        let request = Self::agent(timeout)
            .post(url)
            .set("authorization", authorization)
            .set("content-type", "application/json");
        match request.send_string(body) {
            Ok(response) => {
                let status = response.status();
                Ok((status, response_text(response)?))
            }
            Err(ureq::Error::Status(code, response)) => Ok((code, response_text(response)?)),
            Err(ureq::Error::Transport(error)) => Err(TransportError::connect(error.to_string())),
        }
    }

    fn download(
        &self,
        url: &str,
        destination: &Path,
        timeout: Duration,
    ) -> Result<String, TransportError> {
        use sha2::{Digest, Sha256};

        let response = match Self::agent(timeout).get(url).call() {
            Ok(response) => response,
            Err(ureq::Error::Status(code, _)) => {
                return Err(TransportError::read_body(
                    Some(code),
                    format!("download failed: HTTP {code}"),
                ));
            }
            Err(ureq::Error::Transport(error)) => {
                return Err(TransportError::connect(error.to_string()));
            }
        };
        let status = response.status();
        if !(200..300).contains(&status) {
            return Err(TransportError::read_body(
                Some(status),
                format!("download failed: HTTP {status}"),
            ));
        }
        let mut reader = response.into_reader();
        let mut file = std::fs::File::create(destination).map_err(|error| {
            TransportError::read_body(
                Some(status),
                format!("create {} failed: {error}", destination.display()),
            )
        })?;
        let mut hasher = Sha256::new();
        let mut buffer = [0_u8; 64 * 1024];
        loop {
            let read = reader
                .read(&mut buffer)
                .map_err(|error| TransportError::read_body(Some(status), error.to_string()))?;
            if read == 0 {
                break;
            }
            hasher.update(&buffer[..read]);
            file.write_all(&buffer[..read])
                .map_err(|error| TransportError::read_body(Some(status), error.to_string()))?;
        }
        Ok(hasher
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect())
    }
}
