# 正式制品构建与安装

> 客户运行手册见 [enterprise-runbook.md](./enterprise-runbook.md)（随企业离线包交付为包根 `RUNBOOK.md`）；本文件是**内部**构建、打包与发布说明，不进客户离线包。

## 构建入口

全新 checkout 先按 lock file hydrate 三个独立依赖目录；构建过程不会代替安装依赖：

```bash
npm --prefix webapp ci
(cd daemon && bun install --frozen-lockfile)
npm --prefix deploy/acceptance ci
```

全量构建入口需要部署代号，一次生成同一个 Build ID：

```bash
node deploy/build-all.mjs --deployment <代号>
```

Windows 桌面打包用的 Velopack `vpk` 版本跟随 `daemon/desktop/src-tauri/Cargo.toml` 的 `velopack` 精确 pin，不另存一份版本号；构建时按 `BEECODEAI_VPK` → 仓库内 `daemon/desktop/.toolchain/vpk` → `PATH` 解析，都没找到就按该版本自动 `dotnet tool install` 到 `.toolchain/vpk`（需要 dotnet 与 NuGet 访问）。自动安装失败会明确报错并给出可复制命令，不会降级到其它版本。

发布/验收入口 `build-all.mjs`、`build-desktop.mjs` 要求工作区干净（无未提交的跟踪文件改动），脏工作区直接失败并列出改动，避免制品 metadata 记录 base commit、验收证据无法对应最终提交；本地 POC 需带未提交改动时可加 `--allow-dirty`。`build-daemon.mjs`、`build-app.mjs`、`build-server.mjs` 不受此限制。

演示等不需要 Windows 首次安装器的场景，构建与打包两步都加 `--skip-windows-desktop`：跳过 Windows 桌面安装器（Velopack Setup）与 `windows-x64-setup` target，保留 `windows-x64` 裸 daemon（已装 Windows 机器的 hostSync 就地升级不受影响）。不带参数时企业包行为不变。

```bash
node deploy/build-all.mjs --deployment demo --skip-windows-desktop
node deploy/release.mjs --skip-windows-desktop
```

分别构建使用薄入口；它们与全量构建复用同一实现：

```bash
node deploy/build-server.mjs
bun deploy/build-daemon.mjs
bun deploy/build-daemon.mjs --target windows-x64
node deploy/build-desktop.mjs --deployment <代号>
node deploy/build-app.mjs --deployment <代号>
```

Daemon target 可选 `linux-x64`、`linux-arm64`、`windows-x64`、`macos-x64`、`macos-arm64`。Linux/macOS target 会用 `cargo zigbuild --target <triple> --release --no-default-features` 构建 headless host 并注入 `BEECODEAI_BUILD_ID`（macOS 另注入 `MACOSX_DEPLOYMENT_TARGET=13.0`，并要求 **zig 0.15.x**：按 `BEECODEAI_ZIG` → `CARGO_ZIGBUILD_ZIG_COMMAND` → PATH `zig` 顺序解析，显式设前两者任一即可；默认 python-ziglang 0.17 会产出 macOS minos 15.0，13/14 起不来）；`cargo-zigbuild`、`zig` 与对应 rust target 任一缺失都明确失败，不跳过 host。每次入口都会清空根 `dist/`，分别构建的结果不能在同一目录累积。`build-daemon.mjs` 产出部署无关的裸 daemon（Windows target 不含 Setup）；`build-desktop.mjs --deployment <代号>` 单独构建该代号的 Windows Desktop 与 `beecodeai-windows-x64-setup.exe`（部署代号烧进 Desktop 的 Tauri identity 与 Velopack packId/feed），用 `BEECODEAI_BUILD_ID` 复用同一 Build ID。构建期会临时改写 `src-tauri/tauri.conf.json` 写入该代号的 productName/identifier，并在结束（含失败）后还原，因此同一 checkout 上不同代号的 Desktop 构建必须串行，不能并发。

## 开源构建

开源仓库默认不带企业部署代号：`node deploy/build-all.mjs` 缺省使用中性代号 `oss`；`build-app.mjs` / `build-desktop.mjs` 仍要求显式 `--deployment`（Android product flavor 与 Windows Tauri identity 需要它）。

源码 tarball（`git archive` 或平台导出的 zip/tar）没有 `.git`。构建所需的 commit 记录在根目录 `git-commit.txt`，`.gitattributes` 的 `export-subst` 在归档时把其中的 `$Format:%H$` 展开为 commit；`deploy/build-products.mjs` 与 `daemon/scripts/build-production.mjs` 在缺少 `.git` 时读它，两种来源都拿不到 commit 时明确报错，不静默。

```bash
# 从 git archive 出来的源码目录构建（无 .git）
git archive --format=tar.gz -o /tmp/beecodeai.tar.gz HEAD
mkdir -p /tmp/beecodeai-src && tar -xzf /tmp/beecodeai.tar.gz -C /tmp/beecodeai-src
cd /tmp/beecodeai-src
# 先按「构建入口」hydrate 依赖，再执行：
node deploy/build-all.mjs
```
## Daemon 发布验证

typecheck/build 通过不等于可发布：ESM 产物必须在 `npm pack` → 空目录 `npm install` 后以 `node dist/index.js` 实际启动并完成 listener/register/优雅退出。构建须重写全部 relative specifier 为 Node 可解析扩展名，并递归扫描 `dist/` 验证重写完整；CLI launcher 与 systemd ExecStart 也必须只运行编译产物，禁止 tsx、experimental resolution 或源码 fallback。

最终目录：

```text
dist/
  build-info.json
  server.docker
  daemon/
    metadata.json
    beecodeai-linux-x64.tar.gz
    beecodeai-linux-arm64.tar.gz
    beecodeai-macos-x64.zip
    beecodeai-macos-arm64.zip
    beecodeai-windows-x64.exe
    beecodeai-windows-x64-setup.exe
  acceptance/
    beecodeai-runtime-test.tar.gz
    beecodeai-runtime-test.audit.json
  app/
    prod.apk
    dev.apk
```

Linux 与 macOS 输出同时含 `beecodeai`（daemon）与 `beecodeai-desktop`（headless Rust host）的压缩包（x64/arm64 都含）。Windows 输出两个产物：`beecodeai-windows-x64.exe`（裸 daemon，供 hostSync 原地升级）与 `beecodeai-windows-x64-setup.exe`（Velopack 安装器，供首次安装）。`build-daemon.mjs --target windows-x64` 只发布裸 daemon 条目；只有 `build-desktop.mjs` / `build-all` 才附 `windows-x64-setup` 条目。`dist/daemon/metadata.json` 是发布目录 `/dl/<buildId>/` 的唯一元数据（原 manifest.json/audit.json 已合并）：`schemaVersion=1`，`targets`/`apps` 的 `file` 一律为 ASCII 逻辑名，中文名放在 `displayName`（供 `/dl` 下载响应设置 `Content-Disposition`），构建期断言 `file` 只含 `[A-Za-z0-9._-]`；Linux/macOS target 的 `metadata.targets[].desktop` 记录包内 host 的 `{file, sha256, size, buildId, arch}`，打包后用 `tar -tzf` / `unzip -Z1` 断言归档确实含 `beecodeai-desktop`；构建期 audit 不进入发布目录。

## 企业离线包发布

在 `node deploy/build-all.mjs --deployment <代号>` 之后执行：

```bash
node deploy/release.mjs
```

产出 `dist/enterprise/beecodeai-enterprise-<buildId>/`（包内文件清单见 [enterprise-runbook.md](./enterprise-runbook.md) §1.1；本文件只列构建/发布约束）：

- 消费已构建 `dist/`，不重复构建；依赖镜像统一用 `docker buildx build --output type=docker` 导出为带原 tag 的完整归档，再校验归档确实包含 `manifest.json` 引用的全部 blob，残缺即失败。不用 `docker image save`：本机 content store 只剩索引/清单时它会静默产出只有元数据的归档。
- `server-artifacts/<buildId>/` 与客户 Server 托管目录同构、扁平；发布时逐 target/APK 校验 SHA-256 与 metadata 一致。
- `deploy.sh` 与 `docker-install` 由 Server 部署任务提供（后者用于 Ubuntu 上自动安装 Docker）；缺失即失败。
- 只打印 `sha256sum -c SHA256SUMS` 与 U 盘/预装拷贝说明，不做任何上传。

**交付**：把整个 `beecodeai-enterprise-<buildId>/` 目录拷到 U 盘 / 预装物理机，现场解压；交付前 `sha256sum -c SHA256SUMS` 必须全部 OK。没有 CDN / 对象存储 / 自定义下载 API。

## Webapp / APP 发布

Android APP 是独立制品；Web 静态资源当前由 Server 镜像构建并随 Server 一起发布。构建使用 `node deploy/build-app.mjs --deployment <代号>` 或全量构建入口，产出 APK 以及供 Server 镜像使用的 Web 构建结果。

APK 磁盘名为固定 ASCII 逻辑名（`beecodeai-android-prod.apk` / `beecodeai-android-dev.apk`），版本由 `/dl/<buildId>/` 目录承载；下载时服务端按 metadata 的 `displayName` 返回带 Build ID 的中文名。制品上传到部署环境配置的分发服务；手册不固定主机名、目录、私有 URL 或凭据。上传前后计算文件摘要并确认文件可下载，失败时保留本地制品并报告。

Server 镜像发布后检查入口 HTML、静态资源和 Server Public URL 配置；APP 发布后在受控设备下载对应 flavor，安装并确认版本信息。Web 回滚随 Server 镜像回滚；APK 回滚只替换对应版本文件，不修改 Server 数据库或 Daemon 配置。

## Daemon 安装

Windows Setup 必须在固定工具链构建机上生成：cargo-xwin 镜像 `ghcr.io/rust-cross/cargo-xwin@sha256:9856b895265d4966f212228ba64802cf89337e2a2a537aa2533c1b8784cbc81b`（rustc/cargo 1.89.0、cargo-xwin 0.23.1、Clang 19.1.7）与 Velopack vpk（dotnet tool；版本跟随 `src-tauri/Cargo.toml` 的 `velopack` 精确 pin，解析顺序 `BEECODEAI_VPK` → 仓库内 `.toolchain/vpk` → `PATH`，缺失时自动安装同一版本到 `.toolchain/vpk`）；构建脚本会拒绝版本漂移，并把工具链记录写入 Windows Desktop audit（vpkVersion、stage、feed）。`vpk pack` 的 `--packVersion` 可用 `--pack-version <x.y.z>` 或 `BEECODEAI_PACK_VERSION` 覆盖（缺省由 buildId 单调映射），用于产出 A/B 两个 feed 做升级验收。正式入口使用 `cargo-xwin` runner 交叉构建 MSVC target。验收机不安装这些开发工具，只运行生成的 Setup。

Linux/macOS 解压对应平台压缩包后执行；Windows 首次安装运行 `beecodeai-windows-x64-setup.exe`（界面下载保存为 `艺爪编程安装程序-<buildId>.exe`），已装机器升级由 hostSync 使用 `beecodeai-windows-x64.exe`。

Server 在根路径托管生成的一行安装入口 `/install.sh`（与制品目录 `/dl/` 分离）：Server 用 TS 解析最新 `metadata.json`，把 serverUrl、buildId、部署代号和各平台包的 file+SHA-256 烧进脚本；脚本只认平台、下载、校验、整包解压（Linux/macOS 同时解出 `beecodeai` 与 `beecodeai-desktop`）后交给 `daemon install`，非 root 时由 CLI 自行 sudo/su 提权重入。Windows 自动化用 `/install.ps1`（烧入 serverUrl/buildId，按 metadata 中 target=`windows-x64-setup` 挑 `beecodeai-windows-x64-setup.exe`，校验 SHA-256 后以 `--silent` 静默安装（不打开 Desktop），再执行 `daemon install --config <配置码> --no-start` 完成 enrollment，随后执行 `daemon start` 等待 health 与 register 收敛；hostSync 的裸 daemon 升级不走此入口）。

Linux/macOS：

```bash
curl -fsSL '<serverUrl>/install.sh' -o /tmp/beecodeai.sh && \
  bash /tmp/beecodeai.sh --config 'beecodeai_<Server 生成的配置码>'
```

Linux/macOS 由 `daemon install` 自行 sudo/su 提权安装部署（安装用户取自 SUDO_USER）：每个部署的 daemon 二进制落在 `<安装用户 HOME>/.beecodeai-<部署代号>/bin/beecodeai`（owner = 安装用户，部署自包含）；Linux 把发布包内 `beecodeai-desktop` 复制到 `/usr/local/libexec/beecodeai-host-<部署代号>/beecodeai`，由 root-owned systemd timer `beecodeai-host-<部署代号>.timer` 每 10s oneshot 拉起；macOS 同样复制到 libexec，并由 root-owned LaunchDaemon `/Library/LaunchDaemons/com.beecodeai.host.<部署代号>.plist`（StartInterval=10）每 10s 执行 `--daemon-host`。Linux 管理 systemd 服务 `beecodeai-daemon-<部署代号>`，macOS 写 root-owned 的 `/Library/LaunchDaemons/com.beecodeai.daemon.<部署代号>.plist`（由 system domain 承载）；system LaunchDaemon 通过 `UserName`/`GroupName` 以安装用户身份运行，不依赖图形登录。目标机会执行本地 ad-hoc 签名与复核；压缩包不做 Developer ID 签名或公证。两者升级和同版重装都原子替换部署目录内的二进制。

已有有效配置时，解压后无配置参数重跑 `./beecodeai daemon install --deployment <代号>` 即可保留配置并升级。macOS 全新无配置安装把二进制与 daemon plist 落盘但 `launchctl disable`（保留定义、不启动）；之后必须再次运行 `./beecodeai daemon install --deployment <代号> --config <配置码>` 完成 enrollment、enable + 启动，避免下次开机形成无配置 crash loop。无参数安装遇到已存在但内容无效的配置时明确失败。

macOS 安装仅支持全新部署：system binary、CLI、plist 均写入固定路径并由 LaunchDaemon 开机自启；检测到旧 LaunchAgent、旧入口或既有安装时明确失败，由运维先卸载处理。已有 system 安装的同版/新版可重跑安装包升级。`stop` 只停止当前启动周期；`uninstall` 是长期停用入口并保留安装用户数据。

Windows 图形安装：双击下载得到的 `艺爪编程安装程序-<buildId>.exe`，安装完成后在艺爪编程主界面粘贴同一个 `beecodeai_...` 配置码并保存。

Windows 无人值守安装：

```powershell
.\艺爪编程安装程序-<buildId>.exe --silent
& "$env:LOCALAPPDATA\BeeCodeAI-<代号>\beecodeai.exe" daemon install --deployment <代号> --no-start --config 'beecodeai_<Server 生成的配置码>' --host-executable "$env:LOCALAPPDATA\BeeCodeAI-Desktop-<代号>\current\beecodeai-desktop.exe"
& "$env:LOCALAPPDATA\BeeCodeAI-<代号>\beecodeai.exe" daemon start
```

`--silent` 由 Velopack Setup 完成安装（不打开 Desktop；无配置时安装 hook 注册默认 Limited 的 Scheduled Task、写 HKCU Run 自启并把 daemon seed 复制到 `%LOCALAPPDATA%\BeeCodeAI-<代号>`；已有配置时 hook 只 `daemon stop`，不用已安装的旧 daemon 重注册）；随后 `daemon install --config` 写入配置（enrollment + `daemon-config.json`），注册 Scheduled Task 但不启动服务，也不打开 Desktop 界面；紧接着 `daemon start` 启动并等待本机 health 与 Server register 收敛，脚本退出即在线。仅使用 `--silent` 时，已有有效配置保持字节不变，任务保持启用但未启动；全新机器保持未配置，Daemon Scheduled Task 被禁用，Desktop 配置入口仍可用。普通窗口关闭只隐藏到托盘，“彻底退出”会停止后台 Daemon 并关闭登录自启。

**Windows 交互式验收**：`install.ps1` / `--silent` 覆盖静默路径，交互式安装与「本机」粘贴配置要在真实图形会话验证。目标机若为 libvirt/QEMU 虚拟机，可用 QEMU VNC（`virsh vncdisplay` 得到如 `127.0.0.1:0`，`vncdo -s 127.0.0.1:0 capture shot.png`）；VNC 打字对 `_`、`:` 等符号不可靠时，改用会话内计划任务执行 `powershell -File` 配合 `Set-Clipboard` + `Ctrl+V` 粘贴长配置码。

Linux/macOS 的官方保配置升级入口是重跑完整安装包；Windows 首次安装用 `beecodeai-windows-x64-setup.exe`，已装机器由 root host 通过 hostSync 下载 `beecodeai-windows-x64.exe` 原地替换 Daemon 二进制（不重跑 Setup、不弹 UAC）。不支持手工覆盖单个 Daemon 二进制，以免跳过服务定义、Desktop 和安装器的同步更新。Windows Setup 全程在当前用户态运行（`RequestExecutionLevel user`）、不触发 UAC；默认任务 `LeastPrivilege`，开机自启 Scheduled Task 归当前用户所有，因此 hostSync 升级在任务定义漂移或被删时可在普通权限下自动重新注册。管理员模式任务为 `HighestAvailable`，host 本身以 High 运行，升级重注册仍可完成；切换/修复管理员模式由控制面显式触发一次 UAC，不属于零 UAC 安装路径。

Windows Scheduled Task 归**创建它的 logon session** 所有：同一用户的不同会话也无权覆盖/删除对方创建的任务。典型触发是「SSH/RMM 在 session 0 静默安装（`--silent` + `daemon install --config`）后，用户又到桌面 session 1 粘贴配置码保存」——`schtasks /Create /F` 会返回「拒绝访问」，`daemon install` 据此给出带任务名的可操作错误。处置：在创建它的会话执行 `schtasks /Delete /TN "BeeCodeAI Daemon <代号>" /F` 后重试，或直接在目标会话重新安装。

**Windows 安装器与 hostSync 升级都不管理防火墙**：Daemon 只绑 loopback、经反向隧道出站，不需要入站规则。`083d0f39` 之前的旧版 Setup 曾创建带 `LocalPort 9690` 的入站规则，属历史遗留，已不再由安装器创建或删除；有这些旧规则的机器由运维用管理员 PowerShell 清理。

Windows 桌面（Velopack）安装到 `%LOCALAPPDATA%\BeeCodeAI-Desktop-<代号>`，包含 `current\`（应用文件）、`packages\`（已下载 nupkg）与 `Update.exe`，**没有 `BeeCodeAI.exe` stub**；Daemon 与 seed 在稳定目录 `%LOCALAPPDATA%\BeeCodeAI-<代号>\beecodeai.exe`（首装从 `current\daemon\beecodeai.exe` 复制，已存在则保留；之后由 Host 启动自愈按包内版本对齐），`logs\`（`daemon.log`、`host.log`、`install-hook.log`）、`.quit`、Scheduled Task XML 备份都写在 Daemon 目录内。由当前用户 Scheduled Task `BeeCodeAI Daemon <代号>` 在登录后以 `%LOCALAPPDATA%\BeeCodeAI-Desktop-<代号>\current\beecodeai-desktop.exe --daemon-host` 启动 native host；Daemon、Worker 和 Runtime 子进程由 Job Object 回收。安装全程在当前用户态完成、不触发 UAC（Velopack Setup 零提权）。更新只替换 `current\`（`Update.exe` 原子切换），**不触碰** `%LOCALAPPDATA%\BeeCodeAI-<代号>` 的 Daemon 目录。Daemon 二进制在 Host 每次启动时由「包内对齐」自愈到与 `current\daemon\beecodeai.exe` 相同的 buildId（**升级、降级都覆盖**：装旧版 APP = 整栈旧版；判据是两侧 `--version` buildId，任一读不出则不动；替换前备份 `.bak`、替换后 5s/20s 健康门，失败回滚旧 daemon 并写 `logs\host.log`；自愈不调 hostSync，避免清掉控制面 target）。安装/更新 hook 用包内 daemon 的 `daemon inspect` 定义把计划任务指回当前 Host 并停掉旧实例；**不在安装期间启动 Host**（Velopack 安装器退出时会杀掉应用进程，与 `--no-start` 一致），Host 在打开 APP 或下次登录时启动并对齐；`hostSync` 仍是控制面下发 daemon 升级的通道，顺序是本地先对齐、再处理 hostSync 下发。控制面单独下发的版本只在本次会话生效，下次 Host 启动回到包内版本；要长期固定某版本请装对应版本的桌面 APP。卸载经 Windows“应用和功能”或 Setup 卸载入口：删除 HKCU Run 自启、执行 `daemon uninstall`（失败回退 `schtasks /Delete /TN "BeeCodeAI Daemon <代号>" /F`），保留 `%USERPROFILE%\.beecodeai-<代号>` 数据目录。同机多部署各有独立的 `BeeCodeAI-Desktop-<代号>` 与 `BeeCodeAI-<代号>` 目录。Desktop「保存并重启」与 hostSync 升级都不修改防火墙。Desktop 的产品显示名按部署代号生成：`prod → 艺爪编程`、`dev → 艺爪编程开发版`、其他 `→ 艺爪编程<代号大写>`；同时写入 Tauri `productName`、Velopack `packTitle`、窗口标题和托盘 tooltip。内部 ASCII 标识（`packId`、安装目录、`identifier`、Scheduled Task、HKCU Run 值名、exe / 安装器文件名）保持不变。

默认任务 `RunLevel=LeastPrivilege`、`IdleSettings.StopOnIdleEnd=false`。`%USERPROFILE%\.beecodeai-<代号>\host-settings.json` 保存 `keepAwake`（默认 true；Windows host 持 `ES_CONTINUOUS|ES_SYSTEM_REQUIRED`，屏幕照常熄灭，不需要 UAC，不分电池）与 `runAsAdmin`（默认 false；缺失时按当前任务 RunLevel 推导，读路径不写文件）。控制面打开「以管理员权限运行」时一次 UAC 把任务改 `HighestAvailable` 并重启为 High；关闭再一次 UAC 改回 Limited。已有 Highest 任务在迁移时保留，不会被升级降级。

管理员模式要求当前 Windows 用户属于本机 **Administrators** 组；标准用户不能通过输入另一个管理员密码启用（提权后任务归那个管理员、数据根/任务用户错，`InteractiveToken` 也起不来）。控制面禁用标准用户的开关，后端 `set_run_as_admin`/`repair_daemon` 拒绝。标准用户需要时，先由运维加入 Administrators。

**Windows 部署代号解析**：桌面与 native host 以编译期烧入的 `BEECODEAI_DEPLOYMENT` 为主要身份（Velopack 的 `current` 目录名不可推导），dev/test 可用 `--deployment <代号>` 覆盖；机器级 `BEECODEAI_ENV` 仅作兼容，与编译期不一致时明确报错、拒绝启动，绝不静默读错数据根。CLI `beecodeai daemon <子命令>` 保持 **`BEECODEAI_ENV` → 安装目录 `deployment` 标记 → 安装目录名 `BeeCodeAI-<代号>`**。`deployment` 标记由安装 hook 在复制 daemon seed 时写入 Daemon 目录（纯代号、无 BOM、无换行）；标记与目录名都能解析且不一致时明确报错，不猜测。安装时 `daemon install` 失败不中断安装，但会把子进程输出写入 `%LOCALAPPDATA%\BeeCodeAI-<代号>\logs\install-hook.log` 供诊断。

重跑安装时若同名 Scheduled Task 的定义指向旧安装目录等发生漂移，`daemon install` 会先停止任务再重新注册收敛到当前目录；定义一致则不重复注册（`daemon install --json` 结果的 `taskRegistered` 为 false）。安装 hook 无配置时才 `daemon install --no-start`（默认 Limited）；有配置时只 `daemon stop`，避免旧 daemon 覆盖管理员模式/`StopOnIdleEnd`。`daemon inspect` 只读，从设置/当前任务 RunLevel 推导，不写 `host-settings.json`。

存量机器若 Scheduled Task 仍由旧版提权 Setup 创建（归管理员所有、普通用户改不了定义），由运维一次性处理：用管理员删除旧任务 → 运行新版 `beecodeai-windows-x64-setup.exe`（零提权）→ 确认新任务归当前用户所有；之后进入零提权升级路径，新任务默认 Limited。如果这台机器需要管理员模式，安装后到控制面显式打开「以管理员权限运行」（一次 UAC）。已有 Highest 任务（例如手工配置过）在迁移时保留，不会因为默认值被降回 Medium。旧版 host 二进制含 PowerShell 5.1 的 `[TimeSpan]` 误判、且任务归管理员，不重装不会自动进入该路径。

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
独立 run 拼接发布声明。完整 CLI、manifest 和八道考卷见
[`deploy/acceptance/README.md`](../deploy/acceptance/README.md)。
