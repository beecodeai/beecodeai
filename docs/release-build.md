# 正式制品构建与安装

## 构建入口

全量构建入口无参数，一次生成同一个 Build ID：

```bash
node deploy/build-all.mjs
```

分别构建使用薄入口；它们与全量构建复用同一实现：

```bash
node deploy/build-server.mjs
node deploy/build-daemon.mjs
node deploy/build-daemon.mjs --target windows-x64
node deploy/build-app.mjs
```

Daemon target 可选 `linux-x64`、`linux-arm64`、`windows-x64`、`macos-x64`、`macos-arm64`。每次入口都会清空根 `dist/`，分别构建的结果不能在同一目录累积。

最终目录：

```text
dist/
  build-info.json
  server.docker
  daemon/
    manifest.json
    audit.json
    metafile/<target>.json
    linux-x64.tar.gz
    linux-arm64.tar.gz
    BeeCodeAI-Setup.exe
    macos-x64.zip
    macos-arm64.zip
  app/
    prod.apk
    dev.apk
```

Linux/macOS 继续输出只含 `beecodeai`、`install.sh` 的压缩包；Windows 直接输出唯一的 `BeeCodeAI-Setup.exe`，不再输出 Windows ZIP 或 `install.ps1`。manifest/audit 同时记录 daemon binary、desktop host 和 Setup 的 SHA-256、体积与同一 Build ID。

## Daemon 安装

Windows Setup 必须在固定工具链构建机上生成：cargo-xwin 镜像 `ghcr.io/rust-cross/cargo-xwin@sha256:9856b895265d4966f212228ba64802cf89337e2a2a537aa2533c1b8784cbc81b`（rustc/cargo 1.89.0、cargo-xwin 0.23.1、Clang 19.1.7）和 NSIS 3.10；构建脚本会拒绝版本漂移，并把工具链记录写入 Windows Desktop manifest。正式入口使用 `cargo-xwin` runner 交叉构建 MSVC target。验收机不安装这些开发工具，只运行生成的 Setup。

Linux/macOS 解压对应平台压缩包后执行；Windows 直接运行唯一的 `BeeCodeAI-Setup.exe`。

Linux/macOS：

```bash
./install.sh \
  --server-url 'http://server.tailnet-name.ts.net:9630' \
  --computer-id '<Server 分配的 computer_id>'
```

Linux 会通过 sudo 安装到 `/usr/local/bin/beecodeai` 并管理 systemd；macOS 以当前 GUI 用户安装到 `~/.local/bin/beecodeai`，在目标机执行本地 ad-hoc 签名后管理 LaunchAgent。压缩包不做 Developer ID 签名或公证；ad-hoc 签名只用于让交叉构建的 Mach-O 通过本机 launchd 校验。两者升级和同版重装都直接覆盖固定文件。

Windows：双击 `BeeCodeAI-Setup.exe`，安装完成后直接进入 BeeCodeAI 主界面；Server URL、Computer ID 和 Daemon 重启均在主界面操作。普通窗口关闭只隐藏到托盘，“彻底退出”会停止后台 Daemon 并关闭登录自启。

Windows 安装到 `%LOCALAPPDATA%\BeeCodeAI`，由当前用户 Scheduled Task 在登录后启动 native host；Daemon、Worker 和 Runtime 子进程由 Job Object 回收。卸载使用 Windows“应用和功能”中的 BeeCodeAI 入口，停止并删除任务、Desktop 和日志，但保留 `%USERPROFILE%\.beecodeai-v6`。

## 安装后验收

安装完成后，在控制机运行验收入口；Windows 目标机只接收 Setup 与
`daemon/desktop/src-tauri/windows/release-acceptance-controller.ps1`，不安装 Node.js、Bun、源码或
`node_modules`。控制机通过 `BEECODEAI_WINDOWS_ACCEPTANCE_COMMAND` 指向一个 SSH/WinRM
包装器；包装器把 Setup、可选旧版 Setup 和 controller 脚本传到 Win11，再把 JSON 请求转发给
PowerShell，并只返回单个 JSON 结果：

```bash
npm --prefix daemon run acceptance:release -- \
  --manifest="$PWD/dist/daemon/manifest.json" \
  --target=linux-x64 \
  --installed-executable=/usr/local/bin/beecodeai \
  --acceptance-env-file=/secure/acceptance.env
```

Linux 可用一个 canonical `--runtime=<type>` 按优先级对单个 Runtime 执行两轮完整生命周期；
省略时仍要求 canonical manifest 全部 Runtime。单 Runtime 正式结果只证明该 Runtime，且必须
绑定同一个最终制品，不能外推为完整 Runtime 支持矩阵。Windows 不接受该过滤参数。

Windows 控制机命令示例（包装器负责 staging 请求中的制品并在 Win11 执行
`release-acceptance-controller.ps1`）：

```bash
export BEECODEAI_WINDOWS_ACCEPTANCE_COMMAND='["./scripts/run-win11-acceptance"]'
npm --prefix daemon run acceptance:release -- \
  --manifest="$PWD/dist/daemon/manifest.json" \
  --target=windows-x64 \
  --acceptance-env-file=/secure/acceptance.env
```

controller 会真实执行 clean install、同版重装、可选旧版升级、`BEECODEAI_INSTALL_FAIL_PHASE`
失败注入回滚和卸载，并核对安装后的 Daemon/Desktop Build ID、Scheduled Task 定义、Task
无限运行设置、Run/ARP 与用户数据 marker。`oldSetupPath` 和 `failurePhase` 必须由控制机包装器
在 request 中显式提供；缺少 Win11 返回或返回非零时 acceptance fail closed。

该入口不重新构建 Daemon。它先校验 bundle/binary SHA、安装文件 SHA、Build ID 与 Runtime manifest，并执行已安装二进制的 `beecodeai daemon verify-runtime --help`，确认 Runtime 合同验证 CLI 确实随制品发布；随后再用该二进制执行现有完整 production acceptance。Windows 验收由正式 `BeeCodeAI-Setup.exe` 驱动 clean install、升级/回滚和卸载；每个声明支持的平台必须分别保留成功报告；没有真机或 required Runtime 真 API 结果的平台保持未验证。
