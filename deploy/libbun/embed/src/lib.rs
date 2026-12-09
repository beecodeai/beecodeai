//! ART 受管进程（:daemon）里的 libbun 宿主。
//!
//! 进程里只能有一个 VM（bun_embed_run 第二次返回 -1），所以状态与线程都收在这里；
//! Java 侧（BunHost + DaemonService）只负责起进程、传 argv/envp/cwd/log，以及停止。
mod embed;

use std::ffi::{c_int, c_void, CString};
use std::fs::OpenOptions;
use std::os::fd::AsRawFd;
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::Mutex;

use jni::objects::{JClass, JObjectArray, JString};
use jni::sys::{jint, jstring};
use jni::JNIEnv;

const STATE_IDLE: i32 = 0;
const STATE_STARTING: i32 = 1;
const STATE_RUNNING: i32 = 2;
const STATE_EXITED: i32 = 3;
const STATE_FAILED: i32 = 4;

/// Bun 启动需要大栈（JSC/解析器递归）；18 MiB 是 45607 真机跑通的取值。
const STACK_BYTES: usize = 18 * 1024 * 1024;

static STATE: AtomicI32 = AtomicI32::new(STATE_IDLE);
static LAST_ERROR: Mutex<String> = Mutex::new(String::new());
/// 已解析的 libbun.so 绝对路径：nativeForceExit 复用同一个库，不能从 current_exe 推
/// （ART 进程的 current_exe 是 /system/bin/app_process64）。
static LIB_PATH: Mutex<Option<String>> = Mutex::new(None);

fn set_error(message: String) {
    if let Ok(mut slot) = LAST_ERROR.lock() {
        *slot = message;
    }
}

fn set_state(state: i32) {
    STATE.store(state, Ordering::Release);
}

unsafe extern "C" fn on_exit(code: c_int, _user: *mut c_void) {
    // 嵌入态里 Bun 的 Global::exit 回调完会 park 当前线程；宿主进程就是这一份 VM，直接结束。
    unsafe { libc_exit(code) }
}

unsafe fn libc_exit(code: c_int) -> ! {
    unsafe extern "C" {
        fn _exit(code: c_int) -> !;
    }
    _exit(code)
}

fn to_c_strings(env: &mut JNIEnv, array: &JObjectArray) -> Result<Vec<CString>, String> {
    let len = env.get_array_length(array).map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(len as usize);
    for index in 0..len {
        let item = env
            .get_object_array_element(array, index)
            .map_err(|e| e.to_string())?;
        let text: String = env
            .get_string(&JString::from(item))
            .map_err(|e| e.to_string())?
            .into();
        out.push(CString::new(text).map_err(|e| e.to_string())?);
    }
    Ok(out)
}

fn read_optional(env: &mut JNIEnv, value: JString) -> String {
    if value.is_null() {
        return String::new();
    }
    env.get_string(&value).map(|s| s.into()).unwrap_or_default()
}

struct RunArgs {
    argv: Vec<CString>,
    envp: Vec<CString>,
    log_path: String,
    cwd: String,
    lib_path: String,
    argv0: String,
}

fn run_vm(args: RunArgs) {
    // daemon.log 必须是 O_APPEND：ServiceLogRotation 按 O_APPEND 语义轮转，别的打开方式会写坏文件。
    if let Ok(file) = OpenOptions::new().append(true).create(true).open(&args.log_path) {
        unsafe extern "C" {
            fn dup2(oldfd: c_int, newfd: c_int) -> c_int;
        }
        let fd = file.as_raw_fd();
        unsafe {
            dup2(fd, 1);
            dup2(fd, 2);
        }
    } else {
        set_error(format!("无法打开日志 {}", args.log_path));
    }
    // ART 进程的 cwd 是 /，Bun 会报 CouldntReadCurrentDirectory；runtime 根才是 daemon 的期望 cwd。
    if !args.cwd.is_empty() {
        if let Err(error) = std::env::set_current_dir(&args.cwd) {
            set_error(format!("chdir {} 失败：{}", args.cwd, error));
        }
    }
    let embed = match embed::load(std::path::Path::new(&args.argv0), Some(&args.lib_path)) {
        Ok(value) => value,
        Err(message) => {
            set_error(message);
            set_state(STATE_FAILED);
            return;
        }
    };
    set_state(STATE_RUNNING);
    let argv = embed::to_argv(&args.argv);
    let envp = embed::to_argv(&args.envp);
    let code = unsafe {
        (embed.run)(
            args.argv.len() as c_int,
            argv.as_ptr(),
            envp.as_ptr(),
            Some(on_exit),
            std::ptr::null_mut(),
        )
    };
    set_state(if code < 0 { STATE_FAILED } else { STATE_EXITED });
}

/// Java: com.beecodeai.app.server.BunHost.nativeStart(argv, envp, logPath, cwd, libPath)
#[no_mangle]
pub extern "system" fn Java_com_beecodeai_app_server_BunHost_nativeStart(
    mut env: JNIEnv,
    _class: JClass,
    jargv: JObjectArray,
    jenvp: JObjectArray,
    jlog: JString,
    jcwd: JString,
    jlib: JString,
) -> jint {
    if STATE
        .compare_exchange(STATE_IDLE, STATE_STARTING, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        set_error("VM already started in this process".to_string());
        return -17;
    }
    let argv = match to_c_strings(&mut env, &jargv) {
        Ok(value) => value,
        Err(message) => {
            set_error(message);
            set_state(STATE_FAILED);
            return -22;
        }
    };
    let envp = match to_c_strings(&mut env, &jenvp) {
        Ok(value) => value,
        Err(message) => {
            set_error(message);
            set_state(STATE_FAILED);
            return -22;
        }
    };
    let log_path = read_optional(&mut env, jlog);
    let cwd = read_optional(&mut env, jcwd);
    let lib_path = read_optional(&mut env, jlib);
    let argv0 = argv
        .first()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    // 记下解析后的库路径：nativeForceExit 要用同一个库，而不是从 current_exe 猜。
    let resolved = embed::resolve_lib(std::path::Path::new(&argv0), Some(&lib_path));
    if let Ok(mut slot) = LIB_PATH.lock() {
        *slot = Some(resolved.to_string_lossy().into_owned());
    }
    let args = RunArgs {
        argv,
        envp,
        log_path,
        cwd,
        lib_path,
        argv0,
    };
    match std::thread::Builder::new()
        .name("bun-vm".to_string())
        .stack_size(STACK_BYTES)
        .spawn(move || run_vm(args))
    {
        Ok(_) => 0,
        Err(error) => {
            set_error(format!("pthread_create 失败：{}", error));
            set_state(STATE_FAILED);
            -12
        }
    }
}

/// Java: com.beecodeai.app.server.BunHost.nativeStatus() -> 0..4
#[no_mangle]
pub extern "system" fn Java_com_beecodeai_app_server_BunHost_nativeStatus(
    _env: JNIEnv,
    _class: JClass,
) -> jint {
    STATE.load(Ordering::Acquire)
}

/// Java: com.beecodeai.app.server.BunHost.nativeLastError()
#[no_mangle]
pub extern "system" fn Java_com_beecodeai_app_server_BunHost_nativeLastError(
    env: JNIEnv,
    _class: JClass,
) -> jstring {
    let text = LAST_ERROR
        .lock()
        .map(|v| v.clone())
        .unwrap_or_else(|_| "last error poisoned".to_string());
    env.new_string(text)
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

/// Java: com.beecodeai.app.server.BunHost.nativeStop()
///
/// 给 daemon 一次走自己 SIGTERM 优雅停机链（drainRuntimes）的机会；超时由 Java 侧兜底。
/// VM 没起来时不发信号：那会把宿主进程直接打死，Java 侧就看不到原因了。
#[no_mangle]
pub extern "system" fn Java_com_beecodeai_app_server_BunHost_nativeStop(
    _env: &mut JNIEnv,
    _class: JClass,
) {
    if STATE.load(Ordering::Acquire) != STATE_RUNNING {
        return;
    }
    unsafe extern "C" {
        fn raise(sig: c_int) -> c_int;
    }
    unsafe {
        raise(15);
    }
}

/// Java: com.beecodeai.app.server.BunHost.nativeForceExit(code)
#[no_mangle]
pub extern "system" fn Java_com_beecodeai_app_server_BunHost_nativeForceExit(
    _env: &mut JNIEnv,
    _class: JClass,
    code: c_int,
) {
    let path = LIB_PATH.lock().ok().and_then(|slot| slot.clone());
    let Some(path) = path else { return };
    if let Ok(embed) = embed::load(std::path::Path::new(&path), Some(&path)) {
        unsafe {
            (embed.request_exit)(code);
        }
    }
}
