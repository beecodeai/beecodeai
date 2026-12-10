// WinHTTP 传输：不依赖第三方 HTTP 栈，直接用系统 WinHTTP。

use sha2::{Digest, Sha256};
use std::ffi::c_void;
use std::fs::File;
use std::io::Write;
use std::path::Path;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Networking::WinHttp::{
    WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest, WinHttpQueryDataAvailable,
    WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse, WinHttpSendRequest,
    WinHttpSetTimeouts, WINHTTP_ACCESS_TYPE_NO_PROXY, WINHTTP_FLAG_SECURE,
    WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE,
};

use super::process::{last_error, wide};

const SYNC_REQUEST_TIMEOUT_MS: i32 = 2_500;
/// 下载接收超时：连续这么久收不到数据才算失败。主机版首次 /dl 时服务端要先把整包
/// 从 CDN 拉完才回响应，慢链路下可能静默数分钟；30 秒会把「慢但活着」误判成失败。
const DOWNLOAD_RECEIVE_TIMEOUT_MS: i32 = 900_000;

struct WinHttpHandle(*mut c_void);

impl Drop for WinHttpHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { WinHttpCloseHandle(self.0) };
        }
    }
}

struct HttpResponse {
    _connect: WinHttpHandle,
    request: WinHttpHandle,
}

struct HttpUrl {
    secure: bool,
    host: String,
    port: u16,
    path: String,
}

fn parse_http_url(url: &str) -> Result<HttpUrl, String> {
    let (scheme, rest) = url
        .split_once("://")
        .ok_or_else(|| format!("invalid URL: {url}"))?;
    let secure = match scheme.to_ascii_lowercase().as_str() {
        "http" => false,
        "https" => true,
        other => return Err(format!("unsupported URL scheme: {other}")),
    };
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], rest[index..].to_owned()),
        None => (rest, "/".to_owned()),
    };
    let authority = authority.rsplit('@').next().unwrap_or(authority);
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) if !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()) => (
            host.to_owned(),
            port.parse::<u16>()
                .map_err(|error| format!("invalid URL port: {error}"))?,
        ),
        _ => (authority.to_owned(), if secure { 443 } else { 80 }),
    };
    if host.is_empty() {
        return Err(format!("invalid URL host: {url}"));
    }
    Ok(HttpUrl {
        secure,
        host,
        port,
        path,
    })
}

pub(super) struct WinHttpClient {
    session: WinHttpHandle,
}

impl WinHttpClient {
    pub(super) fn new() -> Result<Self, String> {
        let session = unsafe {
            WinHttpOpen(
                wide("BeeCodeAI-Desktop").as_ptr(),
                WINHTTP_ACCESS_TYPE_NO_PROXY,
                null(),
                null(),
                0,
            )
        };
        if session.is_null() {
            return Err(format!("WinHttpOpen failed: Win32 error {}", last_error()));
        }
        let client = Self {
            session: WinHttpHandle(session),
        };
        client.set_receive_timeout(SYNC_REQUEST_TIMEOUT_MS);
        Ok(client)
    }

    fn set_receive_timeout(&self, receive_ms: i32) {
        unsafe {
            WinHttpSetTimeouts(self.session.0, 1_500, 1_500, 2_500, receive_ms);
        }
    }

    fn send(
        &self,
        method: &str,
        url: &str,
        headers: Option<&str>,
        body: Option<&[u8]>,
    ) -> Result<HttpResponse, String> {
        let parsed = parse_http_url(url)?;
        let host = wide(&parsed.host);
        let connect = unsafe { WinHttpConnect(self.session.0, host.as_ptr(), parsed.port, 0) };
        if connect.is_null() {
            return Err(format!(
                "WinHttpConnect failed: Win32 error {}",
                last_error()
            ));
        }
        let connect = WinHttpHandle(connect);
        let path = wide(&parsed.path);
        let method_wide = wide(method);
        let flags = if parsed.secure {
            WINHTTP_FLAG_SECURE
        } else {
            0
        };
        let request = unsafe {
            WinHttpOpenRequest(
                connect.0,
                method_wide.as_ptr(),
                path.as_ptr(),
                null(),
                null(),
                null(),
                flags,
            )
        };
        if request.is_null() {
            return Err(format!(
                "WinHttpOpenRequest failed: Win32 error {}",
                last_error()
            ));
        }
        let request = WinHttpHandle(request);
        let headers_wide = headers.map(wide);
        let (headers_ptr, headers_len) = match &headers_wide {
            Some(value) => (value.as_ptr(), u32::MAX),
            None => (null(), 0),
        };
        let (body_ptr, body_len) = match body {
            Some(value) => (value.as_ptr() as *const c_void, value.len() as u32),
            None => (null(), 0),
        };
        let sent = unsafe {
            WinHttpSendRequest(
                request.0,
                headers_ptr,
                headers_len,
                body_ptr,
                body_len,
                body_len,
                0,
            )
        };
        if sent == 0 {
            return Err(format!(
                "WinHttpSendRequest failed: Win32 error {}",
                last_error()
            ));
        }
        let received = unsafe { WinHttpReceiveResponse(request.0, null_mut()) };
        if received == 0 {
            return Err(format!(
                "WinHttpReceiveResponse failed: Win32 error {}",
                last_error()
            ));
        }
        Ok(HttpResponse {
            _connect: connect,
            request,
        })
    }

    fn status_code(response: &HttpResponse) -> Result<u16, String> {
        let mut status: u32 = 0;
        let mut length = std::mem::size_of::<u32>() as u32;
        let ok = unsafe {
            WinHttpQueryHeaders(
                response.request.0,
                WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                null(),
                &mut status as *mut u32 as *mut c_void,
                &mut length,
                null_mut(),
            )
        };
        if ok == 0 {
            return Err(format!(
                "WinHttpQueryHeaders failed: Win32 error {}",
                last_error()
            ));
        }
        Ok(status as u16)
    }

    fn read_all(response: &HttpResponse) -> Result<Vec<u8>, String> {
        let mut output = Vec::new();
        loop {
            let mut available: u32 = 0;
            let ok = unsafe { WinHttpQueryDataAvailable(response.request.0, &mut available) };
            if ok == 0 {
                return Err(format!(
                    "WinHttpQueryDataAvailable failed: Win32 error {}",
                    last_error()
                ));
            }
            if available == 0 {
                break;
            }
            let mut buffer = vec![0u8; available as usize];
            let mut read: u32 = 0;
            let ok = unsafe {
                WinHttpReadData(
                    response.request.0,
                    buffer.as_mut_ptr() as *mut c_void,
                    available,
                    &mut read,
                )
            };
            if ok == 0 {
                return Err(format!(
                    "WinHttpReadData failed: Win32 error {}",
                    last_error()
                ));
            }
            if read == 0 {
                break;
            }
            output.extend_from_slice(&buffer[..read as usize]);
        }
        Ok(output)
    }

    pub(super) fn get(&self, url: &str) -> Result<(u16, Vec<u8>), String> {
        let response = self.send("GET", url, None, None)?;
        let status = Self::status_code(&response)?;
        let body = Self::read_all(&response)?;
        Ok((status, body))
    }

    pub(super) fn post_json(
        &self,
        url: &str,
        authorization: &str,
        body: &str,
    ) -> Result<(u16, Vec<u8>), String> {
        let headers =
            format!("Content-Type: application/json\r\nAuthorization: {authorization}\r\n");
        let response = self.send("POST", url, Some(&headers), Some(body.as_bytes()))?;
        let status = Self::status_code(&response)?;
        let received = Self::read_all(&response)?;
        Ok((status, received))
    }

    /// 下载到文件并流式计算 sha256，返回 hex 摘要。
    pub(super) fn download_to_file(&self, url: &str, destination: &Path) -> Result<String, String> {
        self.set_receive_timeout(DOWNLOAD_RECEIVE_TIMEOUT_MS);
        let result = (|| -> Result<String, String> {
            let response = self.send("GET", url, None, None)?;
            let status = Self::status_code(&response)?;
            if !(200..300).contains(&status) {
                return Err(format!("download failed: HTTP {status}"));
            }
            let mut file = File::create(destination)
                .map_err(|error| format!("create {} failed: {error}", destination.display()))?;
            let mut hasher = Sha256::new();
            loop {
                let mut available: u32 = 0;
                let ok = unsafe { WinHttpQueryDataAvailable(response.request.0, &mut available) };
                if ok == 0 {
                    return Err(format!(
                        "WinHttpQueryDataAvailable failed: Win32 error {}",
                        last_error()
                    ));
                }
                if available == 0 {
                    break;
                }
                let mut buffer = vec![0u8; available as usize];
                let mut read: u32 = 0;
                let ok = unsafe {
                    WinHttpReadData(
                        response.request.0,
                        buffer.as_mut_ptr() as *mut c_void,
                        available,
                        &mut read,
                    )
                };
                if ok == 0 {
                    return Err(format!(
                        "WinHttpReadData failed: Win32 error {}",
                        last_error()
                    ));
                }
                if read == 0 {
                    break;
                }
                let chunk = &buffer[..read as usize];
                hasher.update(chunk);
                file.write_all(chunk)
                    .map_err(|error| format!("write {} failed: {error}", destination.display()))?;
            }
            Ok(hex_digest(hasher.finalize().as_slice()))
        })();
        self.set_receive_timeout(SYNC_REQUEST_TIMEOUT_MS);
        result
    }
}

fn hex_digest(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}
