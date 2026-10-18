fn main() {
    // 声明构建脚本依赖该 env：build id 变化时 cargo 必须重新编译，避免沿用旧 build id。
    println!("cargo:rerun-if-env-changed=BEECODEAI_BUILD_ID");
    if let Ok(build_id) = std::env::var("BEECODEAI_BUILD_ID") {
        println!("cargo:rustc-env=BEECODEAI_BUILD_ID={build_id}");
    }
    // Windows 桌面以编译期部署代号为主要身份（Velopack 下 current 目录名不可推导）。
    println!("cargo:rerun-if-env-changed=BEECODEAI_DEPLOYMENT");
    if let Ok(deployment) = std::env::var("BEECODEAI_DEPLOYMENT") {
        println!("cargo:rustc-env=BEECODEAI_DEPLOYMENT={deployment}");
    }
    // headless 构建不编译、也不运行 tauri-build（不校验 frontendDist/externalBin，不生成 GUI 资源）。
    #[cfg(feature = "gui")]
    tauri_build::build();
}
