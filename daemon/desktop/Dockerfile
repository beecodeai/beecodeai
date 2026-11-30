# syntax=docker/dockerfile:1
#
# Windows 桌面（Tauri + Rust）交叉编译的工具链镜像。
#
# 编译由 daemon/desktop/scripts/build-windows.mjs 用 `docker run` 启动，不走 `docker build`：
# crates / MSVC CRT-SDK / Rust target 三份缓存挂在宿主机目录 `~/.cache/beecodeai/desktop-windows/`，
# 不再住在 Docker 构建缓存里（本构建机 daemon.json 的 defaultKeepStorage 为 10GB，缓存会被同机其它构建挤掉，
# 见 docs/release-build.md「构建缓存」）。容器内路径固定为 /work，target 里的绝对路径因此稳定，
# 换任务工作区也能复用编译产物。
#
# 这里只保留两个阶段：
#   source —— 工具链与环境变量，发布编译和测试编译共用；
#   test   —— 只编译 Windows Rust 测试（`node scripts/test-rust.mjs compile-windows`），
#             缓存仍由 Docker 的 cache mount 管理：它只影响测试编译速度，不产出发布制品。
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
COPY daemon/desktop/protocol ./daemon/desktop/protocol
WORKDIR /work/daemon/desktop/src-tauri
COPY daemon/desktop/src-tauri/Cargo.toml daemon/desktop/src-tauri/Cargo.lock ./
COPY daemon/desktop/src-tauri/build.rs ./
COPY daemon/desktop/src-tauri/tauri.conf.json ./
COPY daemon/desktop/src-tauri/src ./src
COPY daemon/desktop/src-tauri/capabilities ./capabilities
COPY daemon/desktop/src-tauri/icons ./icons
COPY daemon/desktop/src-tauri/windows ./windows
# 不要 COPY gen/：它是 tauri_build::build() 编译时生成的（.gitignore 里，仓库和工作区都没有），
# 把它当输入会让干净工作区直接失败——而部署每次都是新工作区。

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
