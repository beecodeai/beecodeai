# syntax=docker/dockerfile:1
#
# Windows 桌面（Tauri + Rust）交叉编译。为什么编译放在 docker build 而不是 docker run：
# 1) 只有 build 才能用 --mount=type=cache —— 缓存由 Docker 统一管理，不需要挂宿主机目录；
# 2) 容器内路径固定为 /work，Rust target 里的绝对路径因此稳定，编译产物可以跨任务工作区复用。
#    宿主机 target 目录带着各工作区的路径，复制到新工作区会直接编译失败（实测）。
ARG CARGO_XWIN_IMAGE=ghcr.io/rust-cross/cargo-xwin@sha256:9856b895265d4966f212228ba64802cf89337e2a2a537aa2533c1b8784cbc81b

FROM ${CARGO_XWIN_IMAGE} AS source
ENV CARGO_INCREMENTAL=0 \
    RUSTFLAGS="-C target-feature=+crt-static" \
    XWIN_CACHE_DIR=/tmp/cargo-xwin \
    CC_x86_64_pc_windows_msvc=/usr/bin/clang \
    CXX_x86_64_pc_windows_msvc=/usr/bin/clang++ \
    PATH=/work/daemon/desktop/toolchain/clang:/usr/local/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
WORKDIR /work
COPY daemon/desktop/toolchain/clang ./daemon/desktop/toolchain/clang
COPY daemon/desktop/host-protocol ./daemon/desktop/host-protocol
WORKDIR /work/daemon/desktop/src-tauri
COPY daemon/desktop/src-tauri/Cargo.toml daemon/desktop/src-tauri/Cargo.lock ./
COPY daemon/desktop/src-tauri/build.rs ./
COPY daemon/desktop/src-tauri/tauri.conf.json ./
COPY daemon/desktop/src-tauri/src ./src
COPY daemon/desktop/src-tauri/capabilities ./capabilities
COPY daemon/desktop/src-tauri/icons ./icons
COPY daemon/desktop/src-tauri/windows ./windows
# 不要 COPY gen/：它是 tauri_build::build() 在镜像内编译时生成的（.gitignore 里，仓库和工作区都没有），
# 把它当输入会让干净工作区直接失败——而部署每次都是新工作区。

FROM source AS build
ARG BEECODEAI_BUILD_ID
ARG BEECODEAI_DEPLOYMENT
ARG TAURI_CONFIG
# 默认 gui + tauri/custom-protocol；BEECODEAI_DEVTOOLS=1 时加上 devtools（GUI harness 用）。
ARG CARGO_FEATURES=gui,tauri/custom-protocol
# 前端产物由 build-all 在宿主构建好带进来（tauri.conf.json 的 frontendDist 是 ../../../webapp/dist）。
COPY webapp/dist /work/webapp/dist
# tauri/custom-protocol 是前端资源内嵌开关：tauri CLI 构建时隐式打开，直接用 cargo 编必须显式写，
# 否则得到一个没有前端的壳（实测 13.7MB vs 20.8MB）。
RUN --mount=type=cache,id=beecodeai-cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=beecodeai-cargo-xwin,target=/tmp/cargo-xwin \
    --mount=type=cache,id=beecodeai-cargo-target-windows,target=/work/daemon/desktop/src-tauri/target \
    cargo-xwin build --release --target x86_64-pc-windows-msvc --locked --features "$CARGO_FEATURES" \
 && mkdir -p /out \
 && cp target/x86_64-pc-windows-msvc/release/beecodeai-desktop.exe /out/ \
 && cp "$(ls -d target/x86_64-pc-windows-msvc/release/build/webview2-com-sys-*/out/x64/WebView2Loader.dll | tail -1)" /out/

# 只编译 Windows Rust 测试（不执行），供 daemon/desktop/scripts/test-rust.mjs compile-windows 使用。
# 测试用到的两样东西发布构建不需要，所以只在这个阶段拷进来：
#   1) tauri 的 sidecar 占位文件（test-rust.mjs 会先创建）；
#   2) 跨仓库契约 fixture：src/tests.rs 按 CARGO_MANIFEST_DIR 的 ../../../ 读 server/tests/fixtures。
FROM source AS test
COPY daemon/desktop/src-tauri/binaries ./binaries
COPY server/tests/fixtures /work/server/tests/fixtures
RUN --mount=type=cache,id=beecodeai-cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=beecodeai-cargo-xwin,target=/tmp/cargo-xwin \
    --mount=type=cache,id=beecodeai-cargo-target-windows,target=/work/daemon/desktop/src-tauri/target \
    cargo-xwin test --locked --no-run --target x86_64-pc-windows-msvc

# 只导出编译结果（--output type=local）。
FROM scratch AS out
COPY --from=build /out /
