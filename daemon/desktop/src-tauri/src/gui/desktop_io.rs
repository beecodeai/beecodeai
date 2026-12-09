//! 桌面文件 I/O：保存文本、下载 URL、打印导出（含 PDF）。
//!
//! 来源：拆分前的 `gui/mod.rs` 第 1039–1088、1114–1133、1210–1435 行，逐行搬移，未改行为。

use std::time::Duration;

use crate::platform::download::{download_to_path, sanitize_filename};

use super::*;
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(600);

/// 仅 devtools/debug 构建：GUI harness 用固定目录跳过保存对话框。
fn harness_save_dir() -> Option<std::path::PathBuf> {
    #[cfg(any(debug_assertions, feature = "devtools"))]
    {
        if let Ok(dir) = std::env::var("BEECODEAI_DESKTOP_HARNESS_SAVE_DIR") {
            let trimmed = dir.trim();
            if !trimmed.is_empty() {
                return Some(std::path::PathBuf::from(trimmed));
            }
        }
    }
    None
}

/// Windows 打印 PDF harness 目录：独立于 `harness_save_dir` 的 devtools cfg，
/// release `--features gui` 包也读该 env（winops 用 `PrintToPdf` 落盘断言）。
/// 生产不设该 env，行为不变。
#[cfg(windows)]
fn print_pdf_dir() -> Option<std::path::PathBuf> {
    let dir = std::env::var("BEECODEAI_DESKTOP_HARNESS_SAVE_DIR").ok()?;
    let trimmed = dir.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(std::path::PathBuf::from(trimmed))
    }
}

/// 选择保存路径：harness 缝隙写固定目录；生产弹原生保存对话框。None=用户取消。
pub(crate) fn pick_save_path(filename: &str) -> Option<std::path::PathBuf> {
    let safe_name = sanitize_filename(filename);
    if let Some(dir) = harness_save_dir() {
        let _ = fs::create_dir_all(&dir);
        return Some(dir.join(safe_name));
    }
    rfd::FileDialog::new().set_file_name(&safe_name).save_file()
}

/// 只接受 http(s)，避免用系统能力打开任意 scheme。
pub(crate) fn validate_http_url(url: &str) -> Result<(), String> {
    let lowered = url.trim().to_ascii_lowercase();
    if lowered.starts_with("http://") || lowered.starts_with("https://") {
        Ok(())
    } else {
        Err("仅支持 http/https 链接".to_owned())
    }
}

#[tauri::command(async)]
pub(crate) fn save_file(filename: String, text: String) -> Result<Option<String>, String> {
    let Some(path) = pick_save_path(&filename) else {
        return Ok(None);
    };
    fs::write(&path, text.as_bytes()).map_err(|error| format!("保存失败：{error}"))?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[tauri::command(async)]
pub(crate) fn download_file(url: String, filename: String) -> Result<Option<String>, String> {
    validate_http_url(&url)?;
    let Some(path) = pick_save_path(&filename) else {
        return Ok(None);
    };
    download_to_path(&url, &path, DOWNLOAD_TIMEOUT)
        .map_err(|error| format!("下载失败：{error}"))?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// 在独立 webview 中打印导出 HTML。
///
/// wry 只暴露 `Webview::print()`（内部走 `PrintOperation::run_dialog`），并没有连接
/// WebKitGTK 的 `print` 信号，因此渲染进程里的 `window.print()` 不会弹原生对话框。
/// 这里先让窗口加载完成，再在 `on_page_load(Finished)` 之后把 HTML 注入当前 document
/// （注入在加载之后，不会被 index.html 覆盖），DOM 稳定后由 `print_ready` 调 wry 打印；
/// 内容为空或调度失败会把错误回传前端。
#[tauri::command]
pub(crate) async fn print_export_html(
    app: tauri::AppHandle,
    state: tauri::State<'_, PrintState>,
    html: String,
    file_name: String,
) -> Result<(), String> {
    if html.trim().is_empty() {
        return Err("导出内容为空".to_owned());
    }
    // 参数名不可信：统一 sanitize（与下载 harness 同口径），只留单一路径组件。
    let safe_name = sanitize_filename(&file_name);
    if let Some(existing) = app.get_webview_window("print") {
        let _ = existing.close();
    }
    let (sender, receiver) = std::sync::mpsc::channel();
    *state.0.lock().map_err(|_| "打印状态不可用".to_owned())? = Some(sender);
    let encoded = serde_json::to_string(&html).map_err(|error| error.to_string())?;
    let encoded_name = serde_json::to_string(&safe_name).map_err(|error| error.to_string())?;
    let injected = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let injected_in_callback = injected.clone();
    #[allow(unused_mut)]
    let mut builder = tauri::WebviewWindowBuilder::new(
        &app,
        "print",
        tauri::WebviewUrl::App("index.html".into()),
    )
    .title("打印导出")
    .visible(true)
    .inner_size(900.0, 700.0)
    .on_page_load(move |window, payload| {
        if payload.event() != tauri::webview::PageLoadEvent::Finished {
            return;
        }
        if injected_in_callback.swap(true, std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        let script = format!(
            "document.open();document.write({encoded});document.close();\
                 (function wait() {{ \
                    if (document.readyState === 'complete') {{ \
                      var text = document.body ? (document.body.innerText || '') : ''; \
                      window.__TAURI_INTERNALS__.invoke('print_ready', \
                        {{ contentLength: text.trim().length, fileName: {encoded_name} }}); \
                    }} else {{ setTimeout(wait, 100); }} \
                 }})();"
        );
        let _ = window.eval(script);
    });
    #[cfg(windows)]
    if let Some(extra) = additional_browser_args() {
        builder = builder.additional_browser_args(&extra);
    }
    builder
        .build()
        .map_err(|error| format!("创建打印窗口失败：{error}"))?;
    // 打印对话框可能停留任意久（选打印机 / 打印到文件 / 选保存位置），不能用短超时在用户
    // 还停留时提前报错；与原有 web 打印路径一致，用 10 分钟兜底，且超时/失败时关掉打印窗口。
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        receiver
            .recv_timeout(Duration::from_secs(600))
            .map_err(|_| "打印窗口长时间未就绪，已取消".to_owned())?
    })
    .await
    .map_err(|error| error.to_string())?;
    if outcome.is_err() {
        if let Some(window) = app.get_webview_window("print") {
            let _ = window.close();
        }
    }
    outcome
}

#[tauri::command(async)]
pub(crate) fn print_ready(
    app: tauri::AppHandle,
    state: tauri::State<'_, PrintState>,
    content_length: usize,
    file_name: String,
) -> Result<(), String> {
    #[cfg(not(windows))]
    let _ = &file_name;
    // 显式按 label 找打印窗口：不能依赖命令注入的 window，避免误操作用户主窗口。
    let Some(window) = app.get_webview_window("print") else {
        return Err("打印窗口不存在".to_owned());
    };
    if content_length == 0 {
        let result = Err("打印内容为空".to_owned());
        if let Some(sender) = state.0.lock().ok().and_then(|mut guard| guard.take()) {
            let _ = sender.send(result.clone());
        }
        return result;
    }
    // 仅 Windows + GUI harness：BEECODEAI_DESKTOP_HARNESS_SAVE_DIR 存在时用 WebView2
    // PrintToPdf 按 file_name 经 sanitize_filename 派生的文件名写盘（与下载 harness
    // 同口径），供 winops 落盘断言，跳过打印预览对话框。生产不设该 env，不走此分支。
    #[cfg(windows)]
    if let Some(dir) = print_pdf_dir() {
        return harness_print_to_pdf(&window, &state, dir, file_name);
    }
    let result = window.print().map_err(|error| format!("打印失败：{error}"));
    if let Some(sender) = state.0.lock().ok().and_then(|mut guard| guard.take()) {
        let _ = sender.send(result.clone());
    }
    // 关窗时机：
    // - 非 Windows：wry 的原生打印对话框阻塞主线程，3s 后关掉打印窗口。
    // - Windows：WebView2 打印预览首帧渲染就要 1-2s，用户还要选打印机/另存为 PDF；
    //   3s 硬关会赶在用户点「打印」前取消打印，所以不自动关，由用户点预览的关闭
    //   按钮；失败/10 分钟超时时仍由 print_export_html 关窗。
    #[cfg(not(windows))]
    {
        let window_for_close = window.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(3));
            let _ = window_for_close.close();
        });
    }
    result
}

/// 仅 Windows + GUI harness：用 WebView2 `PrintToPdf` 把打印窗口内容写成
/// `<harness_save_dir>/<file_name 经 sanitize_filename 派生>`（winops PDF step 断言该文件），完成回调
/// 经 `PrintState` 把结果回传给 `print_export_html`。生产不启用。
#[cfg(windows)]
fn harness_print_to_pdf(
    window: &tauri::WebviewWindow,
    state: &tauri::State<'_, PrintState>,
    dir: std::path::PathBuf,
    file_name: String,
) -> Result<(), String> {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Environment6, ICoreWebView2PrintSettings, ICoreWebView2_7,
    };
    use webview2_com::PrintToPdfCompletedHandler;
    use windows::core::{Interface, HSTRING};

    let sender = state
        .0
        .lock()
        .map_err(|_| "打印状态不可用".to_owned())?
        .take();
    let path = dir.join(sanitize_filename(&file_name));
    // PrintToPdf 对不存在的目录或已存在的文件会失败：先建目录并删掉旧文件。
    std::fs::create_dir_all(&dir).map_err(|error| format!("创建打印保存目录失败：{error}"))?;
    let _ = std::fs::remove_file(&path);
    let path_h = HSTRING::from(path.as_os_str());
    window
        .with_webview(move |platform| {
            let fail = |result: Result<(), String>| {
                if let Some(sender) = sender.as_ref() {
                    let _ = sender.send(result);
                }
            };
            let controller = platform.controller();
            let core = match unsafe { controller.CoreWebView2() } {
                Ok(core) => core,
                Err(error) => {
                    fail(Err(format!("PrintToPdf 获取 WebView2 失败：{error}")));
                    return;
                }
            };
            let core: ICoreWebView2_7 = match core.cast() {
                Ok(core) => core,
                Err(error) => {
                    fail(Err(format!("PrintToPdf 不受支持：{error}")));
                    return;
                }
            };
            let sender_for_handler = sender.clone();
            let handler = PrintToPdfCompletedHandler::create(Box::new(move |error_code, ok| {
                if let Some(sender) = sender_for_handler.as_ref() {
                    let result = if error_code.is_ok() && ok {
                        Ok(())
                    } else {
                        Err(format!("PrintToPdf 失败：{error_code:?}"))
                    };
                    let _ = sender.send(result);
                }
                Ok(())
            }));
            // A4 8.27×11.69 in + 20mm margin（v3 契约）；WebView2 单位是英寸。
            let environment =
                match unsafe { platform.environment().cast::<ICoreWebView2Environment6>() } {
                    Ok(environment) => environment,
                    Err(error) => {
                        fail(Err(format!("PrintToPdf 打印设置不受支持：{error}")));
                        return;
                    }
                };
            let settings = match unsafe { environment.CreatePrintSettings() } {
                Ok(settings) => settings,
                Err(error) => {
                    fail(Err(format!("PrintToPdf 创建打印设置失败：{error}")));
                    return;
                }
            };
            let margin_inches = 20.0 / 25.4;
            if let Err(error) = unsafe {
                settings
                    .SetPageWidth(8.27)
                    .and_then(|_| settings.SetPageHeight(11.69))
                    .and_then(|_| settings.SetMarginTop(margin_inches))
                    .and_then(|_| settings.SetMarginBottom(margin_inches))
                    .and_then(|_| settings.SetMarginLeft(margin_inches))
                    .and_then(|_| settings.SetMarginRight(margin_inches))
            } {
                fail(Err(format!("PrintToPdf 设置 A4 版式失败：{error}")));
                return;
            }
            if let Err(error) = unsafe { core.PrintToPdf(&path_h, &settings, &handler) } {
                if let Some(sender) = sender.as_ref() {
                    let _ = sender.send(Err(format!("PrintToPdf 调用失败：{error}")));
                }
            }
        })
        .map_err(|error| format!("PrintToPdf 调度失败：{error}"))?;
    Ok(())
}

