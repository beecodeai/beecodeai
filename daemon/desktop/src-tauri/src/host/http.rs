use std::time::Duration;

/// 统一 HTTP transport：loopback 探针与 hostSync 共用，避免只依赖 WinHTTP。
pub trait Transport: Send + Sync {
    fn get(&self, url: &str, timeout: Duration) -> Result<(u16, String), String>;
    fn post_json(
        &self,
        url: &str,
        authorization: &str,
        body: &str,
        timeout: Duration,
    ) -> Result<(u16, String), String>;
}

/// 生产实现：ureq 2 + rustls（TLS 根由 ureq 默认的 webpki-roots 提供，与 Bun 默认 bundled roots 同模型）。
pub struct UreqTransport;

impl UreqTransport {
    fn agent(timeout: Duration) -> ureq::Agent {
        ureq::AgentBuilder::new()
            // 不读 HTTP_PROXY/ALL_PROXY：loopback 探针与 hostSync 都不走代理。
            .try_proxy_from_env(false)
            // 整体超时（含读响应体）；connect/read/write 是逐阶段上限，不能替代整体预算。
            .timeout(timeout)
            .timeout_connect(timeout)
            .timeout_read(timeout)
            .timeout_write(timeout)
            .build()
    }
}

fn response_text(response: ureq::Response) -> Result<String, String> {
    // 读响应体超时/中断必须向上报错，不能吞成空 body（否则整体超时会被误当成合同错误）。
    response.into_string().map_err(|error| error.to_string())
}

impl Transport for UreqTransport {
    fn get(&self, url: &str, timeout: Duration) -> Result<(u16, String), String> {
        match Self::agent(timeout).get(url).call() {
            Ok(response) => Ok((response.status(), response_text(response)?)),
            Err(ureq::Error::Status(code, response)) => Ok((code, response_text(response)?)),
            Err(ureq::Error::Transport(error)) => Err(error.to_string()),
        }
    }

    fn post_json(
        &self,
        url: &str,
        authorization: &str,
        body: &str,
        timeout: Duration,
    ) -> Result<(u16, String), String> {
        let request = Self::agent(timeout)
            .post(url)
            .set("authorization", authorization)
            .set("content-type", "application/json");
        match request.send_string(body) {
            Ok(response) => Ok((response.status(), response_text(response)?)),
            Err(ureq::Error::Status(code, response)) => Ok((code, response_text(response)?)),
            Err(ureq::Error::Transport(error)) => Err(error.to_string()),
        }
    }
}
