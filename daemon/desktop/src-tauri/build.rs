fn main() {
    if let Ok(build_id) = std::env::var("BEECODEAI_BUILD_ID") {
        println!("cargo:rustc-env=BEECODEAI_BUILD_ID={build_id}");
    }
    tauri_build::build()
}
