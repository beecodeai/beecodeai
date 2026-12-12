//! 桌面端截屏：抓当前 WebView 可视区，原生按内容区矩形裁切、缩放、编码 JPEG，回原始字节。
//!
//! 三端同名命令 `capture_webview`，内部按平台 cfg 分派；三端只负责「拿到可视区像素」：
//! - Linux/WebKitGTK：snapshot(Visible) → cairo ImageSurface 原始像素
//! - macOS/WKWebView：takeSnapshotWithConfiguration → NSImage → NSBitmapImageRep 原始像素
//! - Windows/WebView2：CapturePreview(PNG) → image 解码
//!
//! 裁切 / 缩放 / JPEG 共用 finish()，压缩策略由 JS 传入（image-compress.ts 单一来源），
//! 与 Android 插件共享「原生一次处理」的行为。
//!
//! 回传是 JPEG 原始字节（tauri::ipc::Response → JS 侧 ArrayBuffer），不是 base64：
//! Tauri 有原生字节通道，省掉 base64 与 +33% 载荷；Android 走 Capacitor JSON 桥才必须 base64。
use std::sync::mpsc;
use std::time::Duration;

/// 截图回调等待上限：窗口隐藏 / 尺寸 0 时平台可能不回回调，必须有界。
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(10);

/// 内容区在 CSS 像素下的矩形（相对视口）。
#[derive(serde::Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub struct CaptureRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// 抓 WebView 可视区，原生裁切 + 缩放 + JPEG，回原始 JPEG 字节。
#[tauri::command]
pub async fn capture_webview(
    window: tauri::WebviewWindow,
    rect: CaptureRect,
    viewport_width: f64,
    max_edge: u32,
    quality: u8,
) -> Result<tauri::ipc::Response, String> {
    let (sender, receiver) = mpsc::channel::<Result<Vec<u8>, String>>();
    window
        .with_webview(move |platform| {
            capture_platform(platform, rect, viewport_width, max_edge, quality, sender)
        })
        .map_err(|error| format!("截图调度失败：{error}"))?;
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        receiver
            .recv_timeout(CAPTURE_TIMEOUT)
            .map_err(|_| "截图超时".to_owned())?
    })
    .await
    .map_err(|error| error.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// 三端共用：按内容区矩形裁切 → 长边压到 max_edge（Lanczos3）→ JPEG。
fn finish(
    rgba: image::RgbaImage,
    rect: CaptureRect,
    viewport_width: f64,
    max_edge: u32,
    quality: u8,
) -> Result<Vec<u8>, String> {
    let width = rgba.width();
    let height = rgba.height();
    // 裁切比例用「图片实际宽 / viewportWidth」换算，不依赖 devicePixelRatio；越界钳位。
    let scale = f64::from(width) / viewport_width.max(1.0);
    let rx = ((rect.x * scale) as i64).clamp(0, i64::from(width) - 1) as u32;
    let ry = ((rect.y * scale) as i64).clamp(0, i64::from(height) - 1) as u32;
    let rw = ((rect.w * scale).round() as i64).clamp(1, i64::from(width) - i64::from(rx)) as u32;
    let rh = ((rect.h * scale).round() as i64).clamp(1, i64::from(height) - i64::from(ry)) as u32;
    let mut cropped = image::DynamicImage::ImageRgba8(rgba).crop_imm(rx, ry, rw, rh);
    let edge = cropped.width().max(cropped.height());
    if edge > max_edge {
        let ratio = f64::from(max_edge) / f64::from(edge);
        cropped = cropped.resize(
            (f64::from(cropped.width()) * ratio).round().max(1.0) as u32,
            (f64::from(cropped.height()) * ratio).round().max(1.0) as u32,
            image::imageops::FilterType::Lanczos3,
        );
    }
    let mut bytes = Vec::new();
    let encoder =
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, quality.clamp(1, 100));
    cropped
        .write_with_encoder(encoder)
        .map_err(|error| format!("JPEG 编码失败：{error}"))?;
    Ok(bytes)
}

// ---------------------------------------------------------------- Linux / WebKitGTK

#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd"
))]
fn capture_platform(
    platform: tauri::webview::PlatformWebview,
    rect: CaptureRect,
    viewport_width: f64,
    max_edge: u32,
    quality: u8,
    sender: mpsc::Sender<Result<Vec<u8>, String>>,
) {
    use webkit2gtk::{SnapshotOptions, SnapshotRegion, WebViewExt};
    platform.inner().snapshot(
        SnapshotRegion::Visible,
        SnapshotOptions::empty(),
        None::<&webkit2gtk::gio::Cancellable>,
        move |result| {
            let outcome = result
                .map_err(|error| format!("截图失败：{error}"))
                .and_then(|surface| {
                    let rgba = cairo_surface_to_rgba(&surface)?;
                    finish(rgba, rect, viewport_width, max_edge, quality)
                });
            let _ = sender.send(outcome);
        },
    );
}

/// cairo ARGB32/RGB24 是 4 字节/像素、小端内存序 B,G,R,A/X；截图不透明，alpha 记 255。
#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd"
))]
fn cairo_surface_to_rgba(surface: &cairo::Surface) -> Result<image::RgbaImage, String> {
    let mapped = surface
        .map_to_image(None)
        .map_err(|error| format!("截图映射失败：{error}"))?;
    let image = mapped.as_ref();
    let width = image.width();
    let height = image.height();
    let stride = image.stride() as usize;
    let mut rgba = Vec::with_capacity(width as usize * height as usize * 4);
    image
        .with_data(|data| {
            for y in 0..height as usize {
                let row = &data[y * stride..y * stride + width as usize * 4];
                for x in 0..width as usize {
                    let p = x * 4;
                    rgba.push(row[p + 2]);
                    rgba.push(row[p + 1]);
                    rgba.push(row[p]);
                    rgba.push(255);
                }
            }
        })
        .map_err(|error| format!("截图数据不可用：{error}"))?;
    image::RgbaImage::from_raw(width as u32, height as u32, rgba)
        .ok_or_else(|| "构造位图失败".to_owned())
}

// ---------------------------------------------------------------- Windows / WebView2

/// CapturePreview 的回调在 UI 线程触发；IStream 本身不是 Send，这里只在同一线程内传递，
/// 包一层满足回调对象的线程标记。
#[cfg(windows)]
struct SendStream(windows::Win32::System::Com::IStream);
#[cfg(windows)]
unsafe impl Send for SendStream {}

#[cfg(windows)]
fn capture_platform(
    platform: tauri::webview::PlatformWebview,
    rect: CaptureRect,
    viewport_width: f64,
    max_edge: u32,
    quality: u8,
    sender: mpsc::Sender<Result<Vec<u8>, String>>,
) {
    use webview2_com::CapturePreviewCompletedHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG;
    use windows::Win32::UI::Shell::SHCreateMemStream;

    let controller = platform.controller();
    let core = match unsafe { controller.CoreWebView2() } {
        Ok(core) => core,
        Err(error) => {
            let _ = sender.send(Err(format!("截图获取 WebView2 失败：{error}")));
            return;
        }
    };
    // 内存流承载 CapturePreview 的 PNG；回调触发即写完，在回调里读回字节。
    let stream = match unsafe { SHCreateMemStream(None) } {
        Some(stream) => stream,
        None => {
            let _ = sender.send(Err("截图创建内存流失败".to_owned()));
            return;
        }
    };
    let stream_for_handler = SendStream(stream.clone());
    let sender_for_handler = sender.clone();
    let handler = CapturePreviewCompletedHandler::create(Box::new(move |error_code| {
        if error_code.is_err() {
            let _ = sender_for_handler.send(Err(format!("截图失败：{error_code:?}")));
            return Ok(());
        }
        let outcome = read_stream(&stream_for_handler.0).and_then(|png| {
            let decoded = image::load_from_memory(&png)
                .map_err(|error| format!("截图解码失败：{error}"))?
                .to_rgba8();
            finish(decoded, rect, viewport_width, max_edge, quality)
        });
        let _ = sender_for_handler.send(outcome);
        Ok(())
    }));
    if let Err(error) = unsafe {
        core.CapturePreview(
            COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
            &stream,
            &handler,
        )
    } {
        let _ = sender.send(Err(format!("截图调用失败：{error}")));
    }
}

/// 读内存流全部字节：先 Seek(0)，再循环读直到 0 字节。
#[cfg(windows)]
fn read_stream(stream: &windows::Win32::System::Com::IStream) -> Result<Vec<u8>, String> {
    use windows::Win32::System::Com::STREAM_SEEK_SET;
    unsafe {
        stream
            .Seek(0, STREAM_SEEK_SET, None)
            .map_err(|error| format!("截图读取定位失败：{error}"))?;
    }
    let mut out = Vec::new();
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let mut read = 0u32;
        let hr = unsafe {
            stream.Read(
                buffer.as_mut_ptr() as *mut core::ffi::c_void,
                buffer.len() as u32,
                Some(&mut read),
            )
        };
        if hr.is_err() {
            return Err(format!("截图读取失败：{hr:?}"));
        }
        if read == 0 {
            break;
        }
        out.extend_from_slice(&buffer[..read as usize]);
    }
    Ok(out)
}

// ---------------------------------------------------------------- macOS / WKWebView

#[cfg(target_os = "macos")]
fn capture_platform(
    platform: tauri::webview::PlatformWebview,
    rect: CaptureRect,
    viewport_width: f64,
    max_edge: u32,
    quality: u8,
    sender: mpsc::Sender<Result<Vec<u8>, String>>,
) {
    use block2::RcBlock;
    use objc2_app_kit::NSImage;
    use objc2_foundation::NSError;
    use objc2_web_kit::WKWebView;

    let raw = platform.inner();
    if raw.is_null() {
        let _ = sender.send(Err("截图获取 WKWebView 失败".to_owned()));
        return;
    }
    let webview = unsafe { &*(raw as *mut WKWebView) };
    let block = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
        let outcome = nsimage_to_rgba(image, error)
            .and_then(|rgba| finish(rgba, rect, viewport_width, max_edge, quality));
        let _ = sender.send(outcome);
    });
    unsafe {
        webview.takeSnapshotWithConfiguration_completionHandler(None, &block);
    }
}

/// NSImage → CGImage → NSBitmapImageRep，取 bitmapData；按 samplesPerPixel / AlphaFirst 归一成 RGBA。
/// 截图不透明，alpha 记 255；不做 PNG/TIFF 中间编码。
#[cfg(target_os = "macos")]
fn nsimage_to_rgba(
    image: *mut objc2_app_kit::NSImage,
    error: *mut objc2_foundation::NSError,
) -> Result<image::RgbaImage, String> {
    use objc2::AnyThread;
    use objc2_app_kit::{NSBitmapFormat, NSBitmapImageRep};

    if !error.is_null() {
        let error = unsafe { &*error };
        return Err(format!("截图失败：{error:?}"));
    }
    if image.is_null() {
        return Err("截图为空".to_owned());
    }
    let image = unsafe { &*image };
    let cg =
        unsafe { image.CGImageForProposedRect_context_hints(std::ptr::null_mut(), None, None) }
            .ok_or_else(|| "截图转换 CGImage 失败".to_owned())?;
    let rep = unsafe { NSBitmapImageRep::initWithCGImage(NSBitmapImageRep::alloc(), &cg) };
    let width = rep.pixelsWide();
    let height = rep.pixelsHigh();
    let stride = rep.bytesPerRow() as usize;
    let samples = rep.samplesPerPixel();
    let bits = rep.bitsPerSample();
    let data = rep.bitmapData();
    if data.is_null() || width <= 0 || height <= 0 || samples < 3 || bits != 8 {
        return Err(format!(
            "截图位图格式不支持：{width}x{height} samples={samples} bits={bits}"
        ));
    }
    let width = width as usize;
    let height = height as usize;
    let samples = samples as usize;
    let alpha_first = rep.bitmapFormat().0 & NSBitmapFormat::AlphaFirst.0 != 0;
    let src = unsafe { std::slice::from_raw_parts(data, stride * height) };
    let mut rgba = Vec::with_capacity(width * height * 4);
    for y in 0..height {
        let row = &src[y * stride..y * stride + width * samples];
        for x in 0..width {
            let p = x * samples;
            match (samples, alpha_first) {
                (4, false) => {
                    rgba.push(row[p]);
                    rgba.push(row[p + 1]);
                    rgba.push(row[p + 2]);
                    rgba.push(255);
                }
                (4, true) => {
                    rgba.push(row[p + 1]);
                    rgba.push(row[p + 2]);
                    rgba.push(row[p + 3]);
                    rgba.push(255);
                }
                _ => {
                    rgba.push(row[p]);
                    rgba.push(row[p + 1]);
                    rgba.push(row[p + 2]);
                    rgba.push(255);
                }
            }
        }
    }
    image::RgbaImage::from_raw(width as u32, height as u32, rgba)
        .ok_or_else(|| "构造位图失败".to_owned())
}

// ---------------------------------------------------------------- 其它平台

#[cfg(not(any(
    windows,
    target_os = "macos",
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd"
)))]
fn capture_platform(
    _platform: tauri::webview::PlatformWebview,
    _rect: CaptureRect,
    _viewport_width: f64,
    _max_edge: u32,
    _quality: u8,
    sender: mpsc::Sender<Result<Vec<u8>, String>>,
) {
    let _ = sender.send(Err("当前平台暂不支持原生截图".to_owned()));
}
