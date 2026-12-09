//! 定位并加载 libbun.so，取三个 C ABI 符号；宿主与 launcher 共用。
//!
//! 为什么不用 DT_NEEDED 链接：libbun.so 装在 <runtime>/usr/lib，不在 Android linker 的
//! 默认搜索路径里；按绝对路径 dlopen 是唯一不依赖 namespaces 配置的方式（45607 真机验过）。
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::path::Path;

extern "C" {
    fn dlopen(filename: *const c_char, flag: c_int) -> *mut c_void;
    fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    fn dlerror() -> *mut c_char;
}

const RTLD_NOW: c_int = 2;

pub type EmbedExitFn = unsafe extern "C" fn(c_int, *mut c_void);
pub type EmbedRun = unsafe extern "C" fn(
    c_int,
    *const *const c_char,
    *const *const c_char,
    Option<EmbedExitFn>,
    *mut c_void,
) -> c_int;
pub type EmbedRequestExit = unsafe extern "C" fn(c_int);

pub struct Embed {
    pub run: EmbedRun,
    // launcher 只跑不要求退出；宿主用它做兜底退出，所以字段在 bin target 里是「未读」。
    #[allow(dead_code)]
    pub request_exit: EmbedRequestExit,
    #[allow(dead_code)]
    pub version: unsafe extern "C" fn() -> *const c_char,
}

/// 定位 libbun.so：显式路径 > 自身目录/../lib > 交给动态链接器的默认搜索。
pub fn resolve_lib(argv0: &Path, explicit: Option<&str>) -> CString {
    if let Some(p) = explicit {
        if !p.is_empty() {
            return CString::new(p).expect("lib path");
        }
    }
    if let Some(dir) = argv0.parent() {
        let candidate = dir.join("../lib/libbun.so");
        if candidate.is_file() {
            return CString::new(candidate.to_string_lossy().as_bytes()).expect("lib path");
        }
    }
    CString::new("libbun.so").expect("soname")
}

pub fn load(argv0: &Path, explicit: Option<&str>) -> Result<Embed, String> {
    let c_path = resolve_lib(argv0, explicit);
    unsafe {
        let handle = dlopen(c_path.as_ptr(), RTLD_NOW);
        if handle.is_null() {
            let raw = dlerror();
            let msg = if raw.is_null() {
                "unknown dlopen error".to_string()
            } else {
                CStr::from_ptr(raw).to_string_lossy().into_owned()
            };
            return Err(format!("无法加载 {}：{}", c_path.to_string_lossy(), msg));
        }
        let sym = |name: &str| -> Result<*mut c_void, String> {
            let c_name = CString::new(name).expect("symbol");
            let ptr = dlsym(handle, c_name.as_ptr());
            if ptr.is_null() {
                Err(format!("{} 缺少符号 {}", c_path.to_string_lossy(), name))
            } else {
                Ok(ptr)
            }
        };
        let run: EmbedRun = std::mem::transmute(sym("bun_embed_run")?);
        let request_exit: EmbedRequestExit = std::mem::transmute(sym("bun_embed_request_exit")?);
        let version = std::mem::transmute(sym("bun_embed_version")?);
        Ok(Embed {
            run,
            request_exit,
            version,
        })
    }
}

/// 由 CString 列表构造以 null 结尾的指针数组（生命周期由调用方持有）。
pub fn to_argv(items: &[CString]) -> Vec<*const c_char> {
    let mut ptrs: Vec<*const c_char> = items.iter().map(|s| s.as_ptr()).collect();
    ptrs.push(std::ptr::null());
    ptrs
}
