//! usr/bin/bun：用 libbun 复刻 bun CLI 的入口（argv 原样交给 Bun 的 bin_entry::main）。
//!
//! 只多做一件事：这个形态下 `bun upgrade` 会下载官方 release 覆盖 `usr/bin/bun`，
//! launcher 被覆盖后 daemon/worker 全坏，所以在进入 Bun 之前拦掉它。
//! `bunx upgrade` 不拦：那是在跑 npm 包的 upgrade 子命令，不是升级 Bun 自己。
use std::ffi::{c_int, c_void, CString};

#[path = "../embed.rs"]
mod embed;

unsafe extern "C" fn on_exit(code: c_int, _user: *mut c_void) {
    unsafe {
        unsafe extern "C" {
            fn _exit(code: c_int) -> !;
        }
        _exit(code)
    }
}

fn main() {
    let mut args: Vec<CString> = std::env::args_os()
        .map(|value| CString::new(value.to_string_lossy().as_bytes()).expect("argv"))
        .collect();
    if args.is_empty() {
        args.push(CString::new("bun").expect("argv"));
    }
    let invoked = args[0].to_string_lossy().into_owned();
    let is_bunx = invoked.ends_with("bunx");
    if !is_bunx && args.get(1).map(|a| a.to_string_lossy() == "upgrade").unwrap_or(false) {
        eprintln!("bun upgrade 不可用：手机上的 Bun 随艺爪编程升级，当前 1.4.5。");
        std::process::exit(1);
    }
    let exe = std::env::current_exe().expect("current_exe");
    let embed = match embed::load(&exe, std::env::var("BEECODEAI_LIBBUN").ok().as_deref()) {
        Ok(value) => value,
        Err(message) => {
            eprintln!("bun: {message}");
            std::process::exit(127);
        }
    };
    let ptrs = embed::to_argv(&args);
    let code = unsafe {
        (embed.run)(
            args.len() as c_int,
            ptrs.as_ptr(),
            std::ptr::null(),
            Some(on_exit),
            std::ptr::null_mut(),
        )
    };
    std::process::exit(code);
}
