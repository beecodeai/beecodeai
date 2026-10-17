fn main() {
    if let Ok(build_id) = std::env::var("BEECODEAI_BUILD_ID") {
        println!("cargo:rustc-env=BEECODEAI_BUILD_ID={build_id}");
    }
    // headless 构建不编译、也不运行 tauri-build（不校验 frontendDist/externalBin，不生成 GUI 资源）。
    #[cfg(feature = "gui")]
    tauri_build::build();
}
