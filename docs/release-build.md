# 正式制品构建与安装

客户部署手册见 [deployment-runbook.md](./deployment-runbook.md)。本文件是**内部**构建、打包与发布说明，不进客户离线包。

## 构建入口

全新 checkout 先按 lock file hydrate 依赖；构建过程不会代替安装依赖：

    npm --prefix webapp ci
    (cd daemon && bun install --frozen-lockfile)
    npm --prefix deploy/acceptance ci

全量构建：

    node deploy/build-all.mjs

默认部署代号 `prod`。构建产物只服务当前 build，不再按部署代号拆多套服务端包；客户端需要 dev flavor 时单独构建。发布构建要求工作区干净；本地 POC 可加 `--allow-dirty`。

Windows 首次安装器依赖 Velopack vpk，版本跟随 `daemon/desktop/src-tauri/Cargo.toml` 的 `velopack` pin；解析顺序 `BEECODEAI_VPK` → `daemon/desktop/.toolchain/vpk` → `PATH`，缺失时按同一版本自动安装到 `.toolchain/vpk`。演示环境可加 `--skip-windows-desktop` 跳过 Setup；这种构建不能用于正式离线包。

薄入口（与全量构建复用同一实现）：

    node deploy/build-server.mjs          # 只构建基础镜像，不含 /dl
    bun deploy/build-daemon.mjs --target windows-x64
    node deploy/build-desktop.mjs --deployment prod
    node deploy/build-app.mjs --deployment prod

Daemon target：`linux-x64`、`linux-arm64`、`windows-x64`、`macos-x64`、`macos-arm64`。Linux/macOS target 用 `cargo zigbuild` 构建 headless host 并注入 `BEECODEAI_BUILD_ID`；工具链缺失明确失败。构建开始会清 `build/`、`dist/release`、`dist/acceptance` 并重写 `dist/build-info.json`。

## 构建目录

    build/
      install.sh                      生成的在线/离线安装器
      deploy-assets/                  安装器 payload 源（README、docker-install、cleanup、components、backup）
      daemon/                         裸 daemon + build 脚本 audit（不进包）
      desktop/windows/                Setup + desktop-feed/
      app/                            beecodeai-app-android.apk、...-dev.apk
      server-artifacts/<buildId>/     13 个物理制品 + metadata.json
      beecodeai-server-amd64.docker
      beecodeai-server-arm64.docker
    dist/
      build-info.json
      release/beecodeai-<buildId>/    离线包
      acceptance/                     runtime-test tar.gz + audit.json

### server-artifacts

`build/server-artifacts/<buildId>/` 是镜像内 `/app/server-artifacts/<buildId>/` 的直接内容，共 14 个文件：

- 5 个 daemon：`beecodeai-linux-x64`、`beecodeai-linux-arm64`、`beecodeai-windows-x64.exe`、`beecodeai-macos-x64`、`beecodeai-macos-arm64`
- 4 个 desktop：`beecodeai-desktop-linux-x64`、`beecodeai-desktop-linux-arm64`、`beecodeai-desktop-macos-x64`、`beecodeai-desktop-macos-arm64`
- `beecodeai-setup-windows-x64.exe`
- `beecodeai-app-android.apk`
- `releases.windows.json`
- `beecodeai-desktop-windows-x64-<buildId>-full.nupkg`
- `metadata.json`

Linux/macOS 的 daemon 与 desktop 都是裸文件，不再打 tar/zip。Windows 的 nupkg 是唯一允许 buildId 进物理文件名的例外；feed 的 `FileName`、metadata 的 `files[].file`、实际文件三者同名。

`metadata.json` schemaVersion=2，只有扁平 `files[]`，每项含 `file/kind/platform/arch/format/sha256/size`，可选 `displayName/channel`。`kind` 为 daemon、desktop、setup、app、feed、update。没有 aliases，`/dl` 纯静态。

## 离线包

    node deploy/release.mjs

产出 `dist/release/beecodeai-<buildId>/`：

    install.sh
    README.md
    SHA256SUMS
    images/amd64/  6 个 .docker
    images/arm64/  6 个 .docker

`install.sh` 是生成文件，内含安装器资产 payload；在线包与离线包同一个文件。首次安装：同目录有 `images/<arch>/` 就 load，否则 pull；重跑时 `config/deploy.env` 的 `IMAGE_REGISTRY` 有值=在线、空=离线，避免 `release/install.sh` 因没有 images 目录误翻成在线。`images/<arch>/` 固定 6 个归档：server、postgres、meilisearch、gitea、gitea-runner、node。server 归档必须 tag `beecodeai-server:<buildId>`，从 `build/beecodeai-server-<arch>.docker` 复制，不重新 build。

release 校验：`metadata.json` schema/数量/文件名/SHA-256/大小；feed `FileName` 必须在 files 中；server 归档必须含 `manifest.json` 引用的全部 blob。任一失败终止，不产出半包。

## 发布镜像

    TCR_USERNAME=... TCR_PASSWORD=... node deploy/publish-images.mjs --build-id <buildId>

或者 arm64 在别处构建：

    TCR_USERNAME=... TCR_PASSWORD=... node deploy/publish-images.mjs \
      --build-id <buildId> --arm64-ref <registry>/<ns>/beecodeai-server:<buildId>-arm64

发布 5 个依赖镜像 mirror + `beecodeai-server:<buildId>` 多架构 manifest，并把 `latest` 指到同一 digest。server 镜像直接以仓库根为 build context（`Dockerfile.dockerignore` 只放行 `build/server-artifacts`），不需要把制品复制到根目录。

## 验收

正式验收在真实 VM + Docker 上走离线包和在线安装两条路径；证据（截图、`docker inspect`、`/dl` 响应、health）随 PR 提交。Runtime 标准测试仍是 `dist/acceptance/beecodeai-runtime-test.tar.gz`，完整 CLI/manifest 见 [deploy/acceptance/README.md](../deploy/acceptance/README.md)。

关键检查：

- 离线包 `sha256sum -c SHA256SUMS` 全 OK。
- `/app/server-artifacts/<buildId>/` 14 个文件；`/dl/<buildId>/metadata.json` 200。
- `/dl/<buildId>/beecodeai-linux-x64`、`/dl/<buildId>/beecodeai-desktop-linux-x64` 200；`/dl/<buildId>/install.sh` 404。
- `/install.sh` 生成的 POSIX 脚本下载两个裸文件、校验 sha256 后调用 `daemon install --host-executable`。
- 重跑 `install.sh` 只替换 `release/`，保留 `config/` 与数据卷。

## 旧布局迁移

旧包根 `deploy.env`、`data/`、`data/gitea`、`server-artifacts/` 不自动迁移。按 deployment-runbook 的迁移一节手工处理；旧目录确认无用后删除。
