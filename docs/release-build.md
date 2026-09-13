# 正式制品构建与安装

## 构建入口

全新 checkout 先按 lock file hydrate 三个独立依赖目录；构建过程不会代替安装依赖：

```bash
npm --prefix webapp ci
(cd daemon && bun install --frozen-lockfile)
npm --prefix deploy/acceptance ci
```

全量构建入口无参数，一次生成同一个 Build ID：

```bash
node deploy/build-all.mjs
```

分别构建使用薄入口；它们与全量构建复用同一实现：

```bash
node deploy/build-server.mjs
bun deploy/build-daemon.mjs
bun deploy/build-daemon.mjs --target windows-x64
node deploy/build-app.mjs
```

Daemon target 可选 `linux-x64`、`linux-arm64`、`windows-x64`、`macos-x64`、`macos-arm64`。每次入口都会清空根 `dist/`，分别构建的结果不能在同一目录累积。

## Daemon 发布验证

typecheck/build 通过不等于可发布：ESM 产物必须在 `npm pack` → 空目录 `npm install` 后以 `node dist/index.js` 实际启动并完成 listener/register/优雅退出。构建须重写全部 relative specifier 为 Node 可解析扩展名，并递归扫描 `dist/` 验证重写完整；CLI launcher 与 systemd ExecStart 也必须只运行编译产物，禁止 tsx、experimental resolution 或源码 fallback。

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
  acceptance/
    beecodeai-runtime-test.tar.gz
    beecodeai-runtime-test.audit.json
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
./install.sh --config 'beecodeai_<Server 生成的配置码>'
```

Linux 会通过 sudo 安装到 `/usr/local/bin/beecodeai` 并管理 systemd。macOS 从目标普通用户执行安装并授权 sudo：root-owned binary 固定为 `/usr/local/libexec/beecodeai-v6/beecodeai`，CLI 为 `/usr/local/bin/beecodeai`，plist 为 `/Library/LaunchDaemons/com.beecodeai.daemon.v6.plist`；system LaunchDaemon 通过 `UserName`/`GroupName` 以安装用户身份运行，不依赖图形登录。目标机会执行本地 ad-hoc 签名与复核；压缩包不做 Developer ID 签名或公证。两者升级和同版重装都原子替换固定文件。

已有有效配置时，无参数重跑 `./install.sh` 即可保留配置并升级。macOS 全新无配置安装只写 binary 与 CLI symlink，不写 system plist；之后必须再次运行发布包 `./install.sh --config <配置码>` 完成 enrollment、定义安装和启动，避免下次开机形成无配置 crash loop。无参数安装遇到已存在但内容无效的配置时明确失败。

macOS 安装、升级和 LaunchAgent 迁移只有在 system job、本机 health 与 Server register 均收敛后才成功；失败必须恢复旧配置、binary、plist、symlink 与旧 job 状态。`stop` 非持久，只停止当前启动周期；系统重启后已配置 LaunchDaemon 恢复自启。`uninstall` 才是长期停用入口，并保留安装用户数据。正式验收必须在安装用户无 GUI session 的冷启动中核 system domain、唯一进程/端口 owner、Server online/Build ID 和至少一个真实 Runtime；登录钥匙串、GUI、登录后 ssh-agent、挂载卷等能力按真实结果报告。

Windows 图形安装：双击 `BeeCodeAI-Setup.exe`，安装完成后在 BeeCodeAI 主界面粘贴同一个 `beecodeai_...` 配置码并保存。

Windows 无人值守安装：

```powershell
.\BeeCodeAI-Setup.exe /S --config 'beecodeai_<Server 生成的配置码>'
```

`/S --config` 完成安装、配置和后台 Daemon 启动，不打开 Desktop 界面。仅使用 `/S` 时，已有有效配置保持字节不变并重启 Daemon；全新机器保持未配置，Daemon Scheduled Task 被禁用，Desktop 配置入口仍可用。普通窗口关闭只隐藏到托盘，“彻底退出”会停止后台 Daemon 并关闭登录自启。

各平台的官方保配置升级入口都是重跑完整安装包；不支持手工覆盖单个 Daemon 二进制，以免跳过服务定义、Desktop 和安装器的同步更新。

Windows 安装到 `%LOCALAPPDATA%\BeeCodeAI`，由当前用户 Scheduled Task 在登录后启动 native host；Daemon、Worker 和 Runtime 子进程由 Job Object 回收。卸载使用 Windows“应用和功能”中的 BeeCodeAI 入口，停止并删除任务、Desktop 和日志，但保留 `%USERPROFILE%\.beecodeai-v6`。

## Runtime 标准测试

`build-all` 同时输出唯一的 controller-side `beecodeai-runtime-test` bundle；audit 文件把它与
本次 Build ID、完整 Git SHA、SHA-256 和体积绑定。Linux 控制机解压该 bundle 并运行 Node.js
24；目标 Windows/macOS/Linux Computer 不安装 Node.js、Bun、源码、依赖或考卷。

正式环境由发布控制器在受控 tailnet 中部署同一次 `build-all` 的 Server artifact 和目标平台
Daemon artifact，创建本轮 Computer 与 fixture Repo，并生成 `formal-target` manifest。SSH/WinRM
只用于 staging、启动目标 supervisor、创建 fixture Repo 和最终清理，不参与逐题执行或故障注入。

```bash
tar -xzf dist/acceptance/beecodeai-runtime-test.tar.gz -C /controller/runtime-test

/controller/runtime-test/bin/beecodeai-runtime-test.mjs doctor \
  --manifest=/controller/run/target.json \
  --runtime=claude \
  --env-file=/secure/provider.env

/controller/runtime-test/bin/beecodeai-runtime-test.mjs verify \
  --manifest=/controller/run/target.json \
  --runtime=claude \
  --profile=full \
  --env-file=/secure/provider.env
```

`formal-target` manifest 记录 target、Computer、平台/架构、Server URL、控制机报告目录、目标
fixture Repo 路径，以及 Server、Daemon、Verifier 三个制品 SHA。Runtime 可用性只认目标 Computer
的正式 `computer/runtimeInfo`；Provider credential 留在控制机，通过正式 `modelProvider/create`
配置。每次运行只证明一个 target、一个 Runtime 和一个 profile，不能跨制品、Git SHA、考卷或
独立 run 拼接发布声明。完整 CLI、manifest 和六道考卷见
[`deploy/acceptance/README.md`](../deploy/acceptance/README.md)。
