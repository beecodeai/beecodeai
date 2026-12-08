//! Meilisearch server 的 Android cdylib 入口：在 App 受管的 `:search` 进程里跑完整的 Meilisearch。
//!
//! 为什么是整条 server 而不是 milli：任务队列/批次、settings、swap、dump/restore、HTTP 语义都在
//! `crates/meilisearch` 里，`setup_meilisearch()` / `create_app()` 是公开 API；原样复用，
//! 上层协议与行为跟现在的独立二进制完全一致。
//!
//! 进程环境的取舍（均为真机 A/B 实测）：
//! - **必须设 TMPDIR**：JSON 文档入库走 `tempfile()`（routes/indexes/documents.rs），App 进程
//!   没有可写 /tmp，缺了会在 `POST /documents` 返回 500 `Permission denied (os error 13)`。
//! - **必须让 dumps 目录可写**：`IndexScheduler::new_without_run` 会
//!   `create_dir_all(&options.dumps_path)?`（index-scheduler/src/lib.rs），默认 `dumps/` 相对 CWD，
//!   而 App 进程 CWD 是只读的 `/` → 启动 EROFS。这里显式给 `MEILI_DUMP_DIR`，不改 CWD。
//! - **不需要 HOME**：analytics 关闭后不构造 SegmentAnalytics；即便构造，`write_user_id` 对写
//!   instance-uid 全部 `let _ = ...` 忽略错误。
//! - `MEILI_SNAPSHOT_DIR` 不是启动必需（启动只建 tasks/update_files/indexes/dumps），设它只是为了让
//!   snapshot API 也有可写落点。
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use actix_web::dev::ServerHandle;
use actix_web::web::Data;
use actix_web::HttpServer;
use clap::Parser;
use jni::objects::{JClass, JString};
use jni::sys::jstring;
use jni::JNIEnv;
use meilisearch::analytics::Analytics;
use meilisearch::personalization::PersonalizationService;
use meilisearch::search_queue::SearchQueue;
use meilisearch::{
    create_app, setup_meilisearch, LogRouteHandle, LogRouteType, LogStderrHandle, LogStderrType, Opt,
    ServicesData, SubscriberForSecondLayer,
};
use tracing_subscriber::filter::LevelFilter;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::Layer;

static SERVER_HANDLE: Mutex<Option<ServerHandle>> = Mutex::new(None);
static RUNTIME_HANDLE: Mutex<Option<tokio::runtime::Handle>> = Mutex::new(None);

fn jstr(env: &mut JNIEnv, s: String) -> jstring {
    env.new_string(s)
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

/// 只保留一个「路由层」占位：本 App 不通过 /logs 路由动态改过滤级别。
fn route_layer() -> LogRouteType {
    let layer: Option<Box<dyn Layer<tracing_subscriber::Registry> + Send + Sync>> = None;
    layer.with_filter(tracing_subscriber::filter::Targets::new().with_target("", LevelFilter::OFF))
}

/// 同 stderr 层：文件层已经在写 data/meilisearch.log，这里不再往 stderr 写（App 进程 stderr 被丢弃）。
fn stderr_layer() -> LogStderrType {
    let layer: Box<dyn Layer<SubscriberForSecondLayer> + Send + Sync> =
        Box::new(tracing_subscriber::fmt::layer().with_writer(std::io::sink));
    layer.with_filter(tracing_subscriber::filter::Targets::new().with_target("", LevelFilter::OFF))
}

/// 安装 tracing：全部日志进 `<dataRoot>/meilisearch.log`（与本机页「搜索日志」同一个文件）。
fn init_logging(data_root: &Path) -> (LogRouteHandle, LogStderrHandle) {
    let (route_layer, route_handle) = tracing_subscriber::reload::Layer::new(route_layer());
    let (stderr_layer, stderr_handle) = tracing_subscriber::reload::Layer::new(stderr_layer());
    let file = tracing_appender::rolling::never(data_root, "meilisearch.log");
    let file_layer = tracing_subscriber::fmt::layer()
        .with_ansi(false)
        .with_writer(file)
        .with_filter(tracing_subscriber::filter::Targets::new().with_target("", LevelFilter::INFO));
    let subscriber = tracing_subscriber::registry()
        .with(route_layer)
        .with(stderr_layer)
        .with(file_layer);
    // 已经装过（重复调用 nativeStart）就保留旧的，不 panic。
    let _ = tracing::subscriber::set_global_default(subscriber);
    (route_handle, stderr_handle)
}

/// Java: com.beecodeai.app.server.SearchService.nativeStart(dataRoot, httpAddr, masterKey) -> JSON
#[no_mangle]
pub extern "system" fn Java_com_beecodeai_app_server_SearchService_nativeStart(
    mut env: JNIEnv,
    _class: JClass,
    data_root: JString,
    http_addr: JString,
    master_key: JString,
) -> jstring {
    let data_root: String = match env.get_string(&data_root) {
        Ok(s) => s.into(),
        Err(e) => return jstr(&mut env, format!("{{\"ready\":false,\"error\":\"dataRoot {e}\"}}")),
    };
    let http_addr: String = match env.get_string(&http_addr) {
        Ok(s) => s.into(),
        Err(e) => return jstr(&mut env, format!("{{\"ready\":false,\"error\":\"addr {e}\"}}")),
    };
    let master_key: String = match env.get_string(&master_key) {
        Ok(s) => s.into(),
        Err(e) => return jstr(&mut env, format!("{{\"ready\":false,\"error\":\"key {e}\"}}")),
    };

    let data = PathBuf::from(&data_root);
    let db_path = data.join("meilisearch");
    let tmp = data.join("tmp");
    let home = data.join("home");
    let dumps = home.join("dumps");
    let snapshots = home.join("snapshots");
    for dir in [&db_path, &tmp, &home, &dumps, &snapshots] {
        if let Err(e) = std::fs::create_dir_all(dir) {
            return jstr(&mut env, format!(
                "{{\"ready\":false,\"error\":\"mkdir {}: {e}\"}}",
                dir.display()
            ));
        }
    }

    // 环境变量必须在 Opt::parse 之前设置（clap 的 env 属性在解析时读取）。
    std::env::set_var("MEILI_DB_PATH", &db_path);
    std::env::set_var("MEILI_HTTP_ADDR", &http_addr);
    std::env::set_var("MEILI_MASTER_KEY", &master_key);
    std::env::set_var("MEILI_ENV", "production");
    std::env::set_var("MEILI_NO_ANALYTICS", "true");
    std::env::set_var("TMPDIR", &tmp);
    std::env::set_var("MEILI_DUMP_DIR", &dumps);
    std::env::set_var("MEILI_SNAPSHOT_DIR", &snapshots);
    let opt = Opt::parse_from(["meilisearch"]);

    let (route_handle, stderr_handle) = init_logging(&data);
    // 线程里的 panic 默认写 stderr（App 进程里会被丢弃），改走 tracing 写进日志文件。
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        tracing::error!(%info, "worker panic");
        default_hook(info);
    }));

    let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<(), String>>();
    std::thread::spawn(move || {
        let rt = match tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .worker_threads(2)
            .build()
        {
            Ok(rt) => rt,
            Err(e) => {
                let _ = ready_tx.send(Err(format!("runtime: {e}")));
                return;
            }
        };
        let handle = rt.handle().clone();
        *RUNTIME_HANDLE.lock().unwrap() = Some(handle.clone());
        let tx_ok = ready_tx.clone();
        let result = rt.block_on(async move {
            let (scheduler, auth) = setup_meilisearch(&opt, handle.clone())?;
            let ip_policy = scheduler.ip_policy().clone();
            let analytics = Analytics::new(&opt, scheduler.clone(), auth.clone()).await;
            let search_queue = SearchQueue::new(
                opt.experimental_search_queue_size,
                std::thread::available_parallelism()
                    .unwrap_or(std::num::NonZeroUsize::new(2).unwrap())
                    .checked_mul(opt.experimental_nb_searches_per_core)
                    .unwrap_or(std::num::NonZeroUsize::MAX),
            )
            .with_time_to_abort(Duration::from_secs(
                usize::from(opt.experimental_drop_search_after) as u64,
            ));
            let services = ServicesData {
                index_scheduler: Data::from(scheduler),
                auth: Data::from(auth),
                search_queue: Data::new(search_queue),
                personalization_service: Data::new(
                    opt.experimental_personalization_api_key
                        .clone()
                        .map(|key| PersonalizationService::cohere(key, ip_policy))
                        .unwrap_or_else(PersonalizationService::disabled),
                ),
                logs_route_handle: Data::new(route_handle),
                logs_stderr_handle: Data::new(stderr_handle),
                analytics: Data::new(analytics),
            };
            let addr = opt.http_addr.clone();
            let server = HttpServer::new(move || create_app(services.clone(), opt.clone(), false))
                .disable_signals()
                .bind(&addr)?
                .run();
            // actix-web 4.14 起 handle 在 Server 上（HttpServer 已不再暴露），必须在 run() 之后取。
            *SERVER_HANDLE.lock().unwrap() = Some(server.handle());
            let _ = tx_ok.send(Ok(()));
            server.await?;
            Ok::<(), anyhow::Error>(())
        });
        if let Err(e) = result {
            tracing::error!("meilisearch embedded server stopped: {e:#}");
            let _ = ready_tx.send(Err(format!("{e:#}")));
        }
    });

    match ready_rx.recv_timeout(Duration::from_secs(90)) {
        Ok(Ok(())) => {
            tracing::info!(addr = %http_addr, "embedded meilisearch ready");
            jstr(&mut env, format!("{{\"ready\":true,\"addr\":\"{http_addr}\"}}"))
        }
        Ok(Err(e)) => {
            tracing::error!(error = %e, "embedded meilisearch failed to start");
            jstr(
                &mut env,
                format!(
                    "{{\"ready\":false,\"error\":{}}}",
                    serde_json::to_string(&e).unwrap_or_else(|_| "\"unknown\"".into())
                ),
            )
        }
        Err(_) => jstr(
            &mut env,
            "{\"ready\":false,\"error\":\"startup timeout (90s)\"}".to_string(),
        ),
    }
}

/// Java: com.beecodeai.app.server.SearchService.nativeStop()
#[no_mangle]
pub extern "system" fn Java_com_beecodeai_app_server_SearchService_nativeStop(
    _env: JNIEnv,
    _class: JClass,
) {
    let handle = SERVER_HANDLE.lock().unwrap().take();
    let runtime = RUNTIME_HANDLE.lock().unwrap().take();
    if let (Some(handle), Some(runtime)) = (handle, runtime) {
        // 优雅停：等 actix 收完在途请求再退出；5 秒不落地就直接结束进程。
        let done = std::thread::spawn(move || {
            runtime.block_on(handle.stop(true));
        });
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !done.is_finished() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}
