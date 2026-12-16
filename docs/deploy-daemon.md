# Daemon 部署手册

Daemon 使用对应平台独立制品部署。构建使用现有 `bun deploy/build-daemon.mjs [--target <target>]` 或全量构建入口；各制品可有不同 Build ID。

Linux/macOS 使用对应平台的裸制品：daemon 为 `beecodeai-linux-x64` / `beecodeai-linux-arm64` / `beecodeai-macos-x64` / `beecodeai-macos-arm64`，桌面端为 `beecodeai-desktop-linux-x64` / `beecodeai-desktop-linux-arm64` / `beecodeai-desktop-macos-x64` / `beecodeai-desktop-macos-arm64`。把 daemon 与桌面端放到同一目录并命名为 `beecodeai` 与 `beecodeai-desktop`。直接从发布目录运行 `daemon install` 时，桌面端二进制解析顺序为：`--desktop-executable` → `BEECODEAI_DESKTOP_BINARY` → 与 `beecodeai` 同目录的 `beecodeai-desktop` → 已安装且 Build ID 与本次发布一致的 `/usr/local/libexec/beecodeai-desktop-<代号>/beecodeai-desktop`；都取不到时明确失败，不静默复用旧副本。

Linux / macOS / Windows 使用同一 CLI 操作语义（Android 主机版见「Android 主机版」一节）：

```text
beecodeai daemon install --deployment <代号> [--config <beecodeai_配置码>] [--port <端口>]
beecodeai daemon start|stop|restart
beecodeai daemon status [--port <端口>]
beecodeai daemon logs [-n N] [-f]
```

CLI 会按平台选择 systemd、system LaunchDaemon 或 Windows Scheduled Task backend；服务名和日志位置由平台实现决定，不要在手册中复制另一套控制命令。

## Android 主机版

Android 主机版把 Server 与接入器跑在 App 进程里（libbun），没有 systemd / launchd / 计划任务，也没有 `~/.beecodeai-<代号>/`。APK 的部署代号由构建参数写入 `BuildConfig.DEPLOYMENT`，宿主启动接入器时透传为 `BEECODEAI_ENV`，因此数据根、主库名和备份清单都跟随 APK 代号（`beecodeai-<代号>.db`）；`BEECODEAI_DIR` 由 App 注入到应用数据根下的 `daemon/` 目录。

- `beecodeai daemon status [--json]` 可用：数据根由 App 通过 `BEECODEAI_DIR` 注入，端口取自 `<数据根>/daemon.runtime.json`，再请求本机 `/api/daemon/status` 核对实例；`--port` 是显式逃生门。
- `daemon install|uninstall|start|stop|restart|logs` 不适用：接入器由客户端进程托管，命令会直接返回这条说明，不提供系统服务操作。

## 平台启动、运行身份与安装权限

| 平台 | 启动时机 | 运行身份 | 安装/升级权限 | GUI |
| --- | --- | --- | --- | --- |
| Linux | 开机 | 安装用户（systemd `User=`），root host 开机 | root/管理员 | daemon 无 GUI 会话（无产品 helper） |
| macOS | 开机 | 安装用户（LaunchDaemon `UserName`），root host 开机 | 管理员 | daemon 无 GUI 会话；外部 macops helper 登录后进 Aqua（非产品交付物） |
| Windows | 用户登录后 | 安装用户（`AtLogOn + InteractiveToken`） | 用户级，不需要管理员 | 登录后可用；锁屏不可输入 |

## 同一主机多个部署

一个物理主机可以并存多个「部署」。每个部署 = 一台逻辑电脑（Server 侧仍是既有 Computer），拥有独立的代号、systemd 服务 / launchd plist、数据根（`~/.beecodeai-<代号>/`）、DB、随机监听端口与二进制（`~/.beecodeai-<代号>/bin/beecodeai`）。部署自包含：新装不再写 `/usr/local/bin`、`~/.local/bin`；系统目录只保留服务定义、桌面端升级代理（`/usr/local/libexec/beecodeai-desktop-<代号>/beecodeai-desktop`）与 root-owned 连接事实副本（`/etc/beecodeai/beecodeai-desktop-<代号>.json`）。

Daemon 不再使用固定端口：启动缺省 `listen(0)`，由 OS 分配随机可用端口；实际端口写入本部署数据根的运行期发布文件 `~/.beecodeai-<代号>/daemon.runtime.json`（不含 secret）。同一主机多个部署各写自己的文件，无需人工规划端口。

Daemon listener 缺省只绑 `127.0.0.1`（IPv4 loopback），不监听非 loopback 地址；Server 经 Daemon 主动出站的反向 WebSocket 隧道访问（见 [架构决策](architecture-decisions.md) 与 [HTTP API 规范](http-api.md)），无需任何入站端口放行。若确需显式监听 IPv6 loopback，可设环境变量 `HOST=::1`（当前没有 ::1 的默认消费者）。

```bash
# v6 部署（自动分配端口，无需 --port）
./beecodeai daemon install --deployment v6 --config 'beecodeai_...'

# 再起一个 v7 部署（与 v6 并存）
./beecodeai daemon install --deployment v7 --config 'beecodeai_...'

# 固定端口复现场景：显式指定端口
./beecodeai daemon install --deployment v6-test1 --port 9701 --config 'beecodeai_...'
```

- 部署代号 `^[a-z0-9][a-z0-9-]{0,30}$`，安装时必填；只保留 `dev`。源码不再内置任何默认代号。
- 缺省不写 `Environment=BEECODEAI_PORT`；显式 `--port` 才写入服务定义并固定监听端口（撞口则启动失败，不静默换口）。
- 运维按部署操作：`systemctl status beecodeai-daemon-<代号>`、`journalctl -u beecodeai-daemon-<代号>`；调用 `~/.beecodeai-<代号>/bin/beecodeai daemon ...` 会按二进制路径**自动识别本部署**，`status` 缺省读本部署 `daemon.runtime.json` 取实际端口，无需设置任何环境变量。为核对端口属于当前进程，`status` 会请求本机 `/api/daemon/status` 并比对发布文件中的 `instanceId`；发布文件缺失或过期时明确显示「运行端口未发布/已过期」，不会去猜端口。macOS 用 `launchctl` 与系统 plist 对应的 label `com.beecodeai.daemon.<代号>`。
- 显式逃生门：`beecodeai daemon status --port <端口>` 可绕过发布文件直接探测指定端口。
- Agent 会话内的 `beecodeai` 由 Daemon 自动注入、指向本部署二进制，Agent 侧无需配置。
- 升级/卸载只影响本部署：只操作本部署的服务定义、二进制与数据根，不触碰其他部署。

Server 的 `computer/installConfig` 返回 `computerId` 和 `installOptions`；每项是一个可用地址（`serverUrl`）与它的 `daemonInstallConfig`，第一项是默认项。安装入口统一只接收 `daemonInstallConfig`（格式为 `beecodeai_<无填充 Base64URL JSON>`），不分别传 Server URL 和 Computer ID。完整安装配置包含 24 小时有效的短期安装授权，在有效期内可重复 enrollment；每次 enrollment 都会签发新 Token，旧 Token 立即失效、旧隧道断开，因此必须按敏感凭据处理：不要写入日志、公共工单、聊天记录或长期保留的 Shell history；安装和失败重试期间只在受控位置临时保存，安装成功或决定放弃且不再重试后立即清理。`serverUrl` 和 `computerId` 本身不是秘密。安装配置过期后失效，Computer 删除后也立即失效；不要修改、拆分或重新编码。更新后等待注册完成，再通过 Server 的 `computer/status` 检查在线状态和当前 Build ID；不要手填会随重启变化的 instanceId，也不要直调内部 Daemon health 作为常规验收命令。

## 平台安装与启动

Linux/macOS 把对应平台的 daemon 与桌面端制品放到同一目录，并按上面的命名准备好后执行：

```bash
./beecodeai daemon install --deployment <代号> --config 'beecodeai_<Server 生成的配置码>'
```

已有有效配置时，可以不传 `--config` 重装或升级；安装程序不重新 enrollment，不改写配置，并用新二进制重启服务（非 root 时会自行 sudo/su 提权，安装用户取自 SUDO_USER）：

```bash
./beecodeai daemon install --deployment <代号>
```

全新机器也可先无配置安装。macOS 此时把二进制与 `/Library/LaunchDaemons/com.beecodeai.daemon.<代号>.plist` 落盘，但 `launchctl disable system/<label>`（plist 保留、不启动）；必须再次运行 `./beecodeai daemon install --deployment <代号> --config <配置码>` 完成 enrollment、安装定义并启动，不能绕过发布安装器直接改写系统服务。Linux 保持其现有未配置安装语义。如已存在的配置文件无法读取、JSON 无效或字段内容无效，无配置安装会明确失败，不会将其当作全新安装。

### Windows：登录后启动

Windows 的 Desktop 安装在 `%LOCALAPPDATA%\BeeCodeAI-Desktop-<代号>`，Daemon 安装在 `%LOCALAPPDATA%\BeeCodeAI-<代号>`，均为用户级，不需要管理员。安装器创建当前用户的 `AtLogOn + InteractiveToken` 计划任务（默认 `Limited`）；登录后启动 Desktop host，再由 host 启动 daemon。

- 开机到登录前：没有用户 Daemon；Server 显示离线；不得把计划任务 Ready 当作在线。
- Windows Update 重启后：等用户登录，不会自动恢复；这是当前合同。
- 锁屏/关屏/合盖：Daemon 继续；系统睡眠时暂停，唤醒后恢复。
- 注销：Daemon 结束；下次登录再启动。
- Windows 不提供系统服务模式；安装与运行都在当前用户下。

Windows 图形安装先解压下载的 setup ZIP、运行里面的安装程序，再在安装后的 Desktop 主界面粘贴同一个配置码。自动化安装解压后直接执行：

```powershell
.\beecodeai-setup-windows-x64.exe --silent
& "$env:LOCALAPPDATA\BeeCodeAI-<代号>\beecodeai.exe" daemon install --deployment <代号> --no-start --config 'beecodeai_<Server 生成的配置码>' --desktop-executable "$env:LOCALAPPDATA\BeeCodeAI-Desktop-<代号>\current\beecodeai-desktop.exe"
& "$env:LOCALAPPDATA\BeeCodeAI-<代号>\beecodeai.exe" daemon start
```

仅 `--silent` 是 Windows 的保配置重装入口（升级走控制面「检查更新」或重跑 Setup）：已有有效配置时不改写配置，只安装、不启动；全新无配置安装后 Daemon Scheduled Task 保持禁用，Desktop 的托盘、开始菜单和手动启动配置入口仍可用。Windows 安装/卸载的 daemon 侧动作统一委托 `beecodeai.exe daemon install|uninstall`；安装器不再创建任何程序级入站防火墙规则（Daemon 只绑 loopback，局域网不可达，无需放行）。之后可在 Desktop 粘贴配置码，或用上述带 `--config` 的静默安装命令完成配置，并由 `daemon start` 启动并等待 ready。仓库内 `deploy-wrapper.ps1` 和 `release-acceptance-controller.ps1` 只用于正式制品验收，不是普通部署入口。

不支持手工覆盖单个 Daemon 二进制作为升级方式；这会绕过服务定义、Desktop 和安装器的同步更新。官方的“只升级程序、不改配置”方式是无参数重跑当前平台的完整安装包。Windows 的 desktop/sync 原地升级（Rust 桌面端）只替换 Daemon 二进制；另外桌面端每次启动会用包内 `current\daemon\beecodeai.exe` 对齐稳定目录 daemon（buildId 不同就换，升级/降级都覆盖，`.bak` + 健康门 + 失败回滚），这是发布包行为，不是手工覆盖。装/更新后 daemon 不会自动启动（与 `--no-start` 一致），打开 APP 或下次登录时启动并对齐。

### Windows 自动登录（可选，非产品功能）

当前版本不提供自动登录入口，也不采集/保存 Windows 密码。需要“开机即用”的专用机器，由用户/IT 按 Windows 官方方式自行配置。

常见方式：

- `AutoAdminLogon` 注册表：密码以明文存放在注册表，且该注册表值可被 Authenticated Users 组远程读取（微软官方说明）。
- Sysinternals Autologon：把密码写入 LSA secret；本机管理员可还原。

可能失效：密码修改/过期；组策略登录横幅；EAS 密码策略；域/Entra 网络未就绪；最后一个控制台用户改变 `DefaultUserName`；用户按 Shift 跳过。

安全代价：能物理接触机器的人可直接进入已登录桌面，访问该账户的文件、凭据与网络。只适合物理可控的专用机器，不是普通笔记本/企业受管机器的默认形态。自动登录只解决开机一次；睡眠/屏保后仍可能要求密码。

### macOS：安装与 GUI 边界

daemon 进程本身没有 GUI 会话；登录后可通过 LaunchServices 启动签名 helper 进入 Aqua，但该 helper 由外部工具（macops/MacOpsHelper）提供，当前不是产品交付物；产品不提供 macOS GUI 自动化。TCC 授权绑定签名身份；登录前没有 Aqua 会话，登录钥匙串、ssh-agent、网络盘/VPN 也不保证可用。产品不得因 daemon 在线而宣称 GUI 可用。

macOS 安装会在本机对跨平台 Mach-O 执行 ad-hoc 签名校验/修复，不代表 Developer ID 公证；codesign 与 `launchctl print` 探测的输出不转发到终端，只在失败时进入错误信息。

TCC 授权绑定的是二进制签名身份：ad-hoc 签名每次构建 cdhash 都会变，所以升级接入器后访问「桌面 / 文稿 / 下载」这类受保护目录会再次弹窗、需要重新授权；只有正式 Developer ID 签名能让授权跨版本保留。

macOS 安装必须由目标普通用户启动并授权：桌面 APP 内安装走 macOS 系统授权弹窗（osascript），命令行安装走 sudo。安装器把二进制放进 `~/.beecodeai-<代号>/bin/beecodeai`（owner = 安装用户），system definition 为 `/Library/LaunchDaemons/com.beecodeai.daemon.<代号>.plist`（root-owned，由 system domain 承载）；LaunchDaemon 使用 `UserName`/`GroupName` 降权到安装用户，并使用该用户 HOME、shell 和 `~/.beecodeai-<代号>/logs/`。不再安装共享 CLI symlink。另一管理员不能静默接管既有安装。安装前会做**同部署 scope** 的 legacy 检测：若 `~/Library/LaunchAgents/com.beecodeai.daemon.<代号>.plist` 存在或 `gui/<uid>/com.beecodeai.daemon.<代号>` 已加载，则明确失败并要求先卸载；不检测其他部署的 label，因此 v6/v7 互不误伤。

macOS 桌面端由独立 LaunchDaemon `/Library/LaunchDaemons/com.beecodeai.desktop.<代号>.tick.plist` 承载（RunAtLoad + StartInterval=60、无 KeepAlive），以 root 每 60s 执行 `/usr/local/libexec/beecodeai-desktop-<代号>/beecodeai-desktop tick --data-root ~/.beecodeai-<代号>`（cwd=dataRoot）；桌面端二进制由安装器更新，desktop/sync 只替换 daemon 二进制。

`--no-start` 时 daemon 与桌面端的 plist 都保留但 `launchctl disable`；`daemon start`/`restart` 先 `enable`，未加载时 `bootstrap`。macOS 安装（daemon/桌面端的 plist 与桌面端配置）失败会回滚到安装前的定义、配置与 loaded 状态；`daemon start`/`restart` 的桌面端激活失败只告警，不影响 daemon 已启动的结果。

`beecodeai daemon start|restart` 会等待 system job、本机 health 和 Server register 收敛后才成功；`stop` 只停止当前启动周期。长期停用使用 `beecodeai daemon uninstall`，它移除本部署的 system definition 与二进制，保留配置、DB 与 tasks。每个部署独立安装/卸载，互不影响。

system LaunchDaemon 能在安装用户未图形登录时启动 Daemon；它不保证登录钥匙串、GUI session、登录后 ssh-agent、网络盘或 VPN 可用。相关 Runtime 必须以实际 `runtimeInfo`、self-test 或启动错误为准，不得因 Daemon 在线而宣称可执行。

## 自动升级（收敛到服务器同版本）

Server 自带本 build 的接入器制品清单（`/app/server-artifacts/<buildId>/metadata.json`；主机版 APK 只带清单，二进制按需从 CDN 拉）。已经装过接入器的桌面电脑会自动向服务器版本收敛，不需要逐台点「升级接入器」；Android 主机版的接入器与内置 Server 同属一个 APK，不在这个链路里——没有独立接入器制品，接入器随 App 更新（见 [android-app.md](./android-app.md)）。

**机制**：每台桌面电脑的 host 每 60 秒调一次 `daemon/desktop/sync`；Server 在这个回答里判断该不该升，要升就写目标版本并返回安装计划，host 自己下载、校验、原子替换、重启服务，健康门禁不过就回滚。

- **第 1 轮**（Server 进程启动后的前 10 分钟）只升空闲机器（没有准备中 / 正在跑 turn / 跑后台任务的会话）；正在跑任务的机器等这一轮结束。
- **第 2 轮起**不再区分是否空闲，全部强制升级；被中断的 turn 由接入器重启后的续跑机制恢复。
- **轮次退避**：第 1 轮 10 分钟、之后 20、40、80 分钟……封顶 24 小时；每个轮次最多自动尝试一次，失败后到下一个轮次起点才重试。发布新 build 会重置轮次。
- **并发软上限 2 台**：同时最多 2 台在装，完成一台放一台；多台机器同时准入时可能多放几台（软上限，不加严格锁）。机队越大总时长越长，10 分钟不是硬要求。
- **只升不降**：服务器回滚后已经升到新版本的接入器不会自动降回；需要一致时在电脑页手动选旧版本。手动降级也会记一次尝试，要等下一个轮次起点才会被自动升回（最坏 24 小时）。
- **制品拿不到就不下发**：本地文件、缓存、云端制品基址三者都不可用时跳过自动升级（不写目标、不记失败），基址恢复后自动继续。

**下载超时**：接入器下载只设**停滞**超时，不设整体超时——Linux/macOS 连接 15 秒、连续 900 秒没有收到任何数据才失败；Windows 接收超时 900 秒。

900 秒是「连续无数据」的上界，不是总时长。两条 `/dl` 路径的行为不同，排障时要分开看：

| 部署形态 | `/dl` 行为 | 900 秒意味着 | 慢链路能否升完 |
| --- | --- | --- | --- |
| 自建 Docker 服务器（镜像自带 9 个程序） | 首次下载把 `.zst` 解压一次落盘，之后直接读原件出流，**持续有数据** | 只要不出现连续 15 分钟零字节，慢多久都能升完 | 能。实测 2 Mbps（256 KiB/s）约 8 分钟；64 KiB/s 约 29 分钟同样能升完 |
| 自建 Docker 服务器取移出的三项（setup、nupkg、主机版 APK） | 服务端先把对象从云端制品基址拉完才回响应，**这段时间零字节** | 静默期必须 < 900 秒 | 实际下载速度 ≥ 约 128 KiB/s 才能等到 |
| 主机版内置服务器（APK 里只带 `metadata.json`） | 9 个程序和三项都从云端取，同样是先拉完再回响应 | 静默期必须 < 900 秒 | 同上 |

真正卡死的连接由服务端 60 秒停滞超时先失败并立刻返回错误，不会真等满 15 分钟。

**制品缓存**：`/dl` 下发 `.zst` 时，同一版本同一文件只在第一次被下载时解压一次，校验后落进
`BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR`（Docker 用命名卷），之后所有人读这份原件；并发下载同一个包只解压一次。
缓存按实际被下载过的文件占空间：只下 Linux x64 接入器约 108 MiB，九件全用到约 532 MiB，旧版本在下次用到新版本时清掉。
**磁盘满时这次下载直接失败**并报「服务器磁盘空间不足」，不换方式重试；腾出空间后重新点下载即可。

**慢速公网 / 自建反代的首次升级**：这个能力上线前的旧接入器仍是 60 秒整体下载超时，慢速站点第一次自动升级会失败——自动升级无法自举。要先重跑完整安装包或先更新桌面端（安装器本身是停滞超时）。客户自备反代（如 nginx 默认 `proxy_read_timeout` / `send_timeout` 60 秒）也要放长到 ≥ 10–30 分钟，否则下载会被反代掐断。

**兼容**：仍是既有 sync 协议，没有新增 RPC 或字段；旧接入器照常按「有待装目标」升级，只是不会自己发起。

## 存量主机运维（A11）

本版不写自动迁移或兼容代码。已有旧部署的机器由运维按下述步骤重跑新版安装包；数据根、DB、tasks 与配置原样保留。

**Linux**：用新版发布制品重跑安装（已有有效配置时不需要 `--config`）：

```bash
./beecodeai daemon install --deployment <代号>
```

安装器不改写配置，只原子替换 `<dataRoot>/bin/beecodeai`，并把发布目录内的 `beecodeai-desktop` 复制到 `/usr/local/libexec/beecodeai-desktop-<代号>/beecodeai-desktop`，同时写桌面端 unit（`ExecStart=<libexec>/beecodeai-desktop tick --data-root <dataRoot>`、`WorkingDirectory=<dataRoot>`）与 timer。

**macOS**：旧版入口可能是 `~/Library/LaunchAgents/com.beecodeai.daemon.<代号>.plist`（GUI LaunchAgent）。新版只写 system domain 的 `/Library/LaunchDaemons/com.beecodeai.daemon.<代号>.plist`，安装前会做同部署 scope 的 legacy 检测并明确失败；因此先卸载旧入口再安装：

```bash
./beecodeai daemon uninstall
./beecodeai daemon install --deployment <代号> --config 'beecodeai_<Server 生成的配置码>'
```

`daemon uninstall` 只移除本部署的系统定义与二进制，保留安装用户数据、配置与 DB；重新安装后按既有数据继续。重装会把桌面端副本与 LaunchDaemon 更新为当前构建（`beecodeai-desktop tick`），并把同部署 label 的持久 disable 记录清为 enable。

## 目标机 Git 凭据与 PR CLI（代码库/PR 能力前置）

Daemon 在目标机 clone 任务代码库时，Git 认证使用 **Daemon 运行用户的 OS 登录环境**
（SSH key、`.netrc` 或 git credential helper）；平台下发的 repo credential 只物化到
Runtime 进程供 Agent 会话使用，不参与 daemon 的 clone。

- 私有仓库：目标机需要能访问该仓库的凭据；凭据缺失时任务工作目录**可能是空白或旧内容**（不一定是空目录），Agent 读不到源码。
  - SSH（`git@host:owner/repo.git`）：把目标机用户的公钥加到**该仓库的 Deploy Key** 或账号的 **SSH keys**。
    公钥在 App「电脑 → 该电脑 → Git → SSH 公钥」查看；还没有时点「生成公钥」（私钥只保存在本机）。
  - `known_hosts` 不需要手工准备：daemon 的 clone 使用 `StrictHostKeyChecking=accept-new`，首次连接自动记住主机键；
    已知主机的键发生变化时仍按 ssh 默认硬失败。
  - HTTPS：配置 credential helper（如 `gh auth login`、GCM）或 `~/.netrc`。
- 克隆失败的具体原因见 `beecodeai daemon logs`；首提示词「准备状态」与会话详情页的系统提示都会给出原因。

`beecodeai pr view/list/create/merge/close/update` 复用 daemon 主机上对应平台 CLI 的登录态：

- GitHub → `gh`（预装并 `gh auth login`）；
- GitLab → `glab`（需 v1.82.0+；`mr view/list --output json` 自 v1.37.0 起、`mr list --created-*` 自 v1.82.0 起，更旧的版本会以 `unknown flag` 失败）；
- Gitea → `tea`（见 [Gitea 接入](gitea-integration.md)）。

Gitee 的描述回读走 Gitee 官方 REST：复用登录环境里的 `GITEE_TOKEN`，或 daemon 主机上 mcporter 的 gitee 登录；token 只在内存中使用，不落盘、不记录。没有可用 token 时 `pr view` 的描述为空，`pr update` 在改描述前失败；只改标题不受影响。

未安装或未登录时命令以明确错误失败（`not_installed` / `not_authenticated`），不会静默。

- GitLab 也支持用环境变量 `GITLAB_HOST` + `GITLAB_TOKEN` 鉴权，不需要 `glab auth login`：`GITLAB_HOST` 同时作为该 token 所属 host，同 host 的变更操作直接使用它。跨 host 的变更改用目标 host 自己的 gh/glab/tea 登录态，环境 token 不会发给其他 host（登录环境自行设置的 `GITLAB_API_HOST` 等 API 地址覆盖除外，链接改不了登录环境）；没设 `GITLAB_HOST` 时，view/status/merge 以任务工作区的 git remote host 作为 token 所属 host，create/list 需要一次 `glab auth login`。既不属于该 host、也不在本机 CLI 登录态里的主机（例如恶意链接里的地址）会被拒绝。

## 监听地址与端口

Daemon listener **缺省只绑 `127.0.0.1`（IPv4 loopback）**，不监听任何非 loopback 地址：

- **不需要任何入站端口放行**。Server→Daemon 不再直连：Daemon 主动向 Server 建立反向 WebSocket（`wss`）隧道，隧道内承载标准 HTTP/2 双工，Server 按 `computerId` 在内存中寻址（见 [ADR-002](architecture-decisions.md) 与 [HTTP API 规范](http-api.md)）。
- **本机 CLI/worker** 仍经 `http://127.0.0.1:<端口>` 访问 Daemon，不受影响。
- 免鉴权的 `GET /api/daemon/status` 事实保留：绑 loopback 后仅本机可读，局域网不可达。
- **端口由 OS 随机分配**（`listen(0)`，Linux 默认临时端口段 `32768–60999`），实际端口写入本部署数据根 `~/.beecodeai-<代号>/daemon.runtime.json`；`status` 缺省读该文件并核对 `instanceId`。
- 显式 `--port` 与 `daemon.runtime.json` 端口发布**保留**，用于同机多实例/调试等需要固定端口的场景。
- **Windows 安装器不再创建程序级入站防火墙规则**。历史机器上遗留的 `BeeCodeAI-<deployment>-Daemon-Inbound-TCP` 规则在绑 loopback 后不产生任何作用（惰性），不做兼容/清洗；由运维在拆线时删除。

## V 代号切代

部署代号（如 v6、v7、v8）只是同一主机上的隔离标识，不是代际升级链：不提供 v6 → v7 的迁移或兼容，也不共享数据根、服务定义或端口发布文件。要换代号就是新建一个部署；要保留旧数据就用旧代号的安装包继续升级。同一主机可并存多个代号。

V 代号是部署隔离代，不等同于 package.json semver 或 Android versionCode/versionName。源码不再内置任何代号：切代 = 安装时 `./beecodeai daemon install --deployment <新代号> ...`、打包时 `node deploy/build-app.mjs --deployment <新代号>`，源码零改动。旧代服务、数据根、DB 原样保留，可继续运行或回滚；旧代生产端口/env 的安全拒绝清单仍 additive 保留。验证包含全量 daemon/webapp 检查和实际 prod APK 的 package/label。

保留代号只有 `dev`（本地运行时身份，数据根在仓库 `data/`）。`acceptance` 是普通代号：同一台机器上如果手工起了一个只设 `BEECODEAI_ENV=acceptance` 的 daemon，又安装了 `--deployment acceptance` 的服务，两者会共用 `~/.beecodeai-acceptance`；验收环境本身用 `BEECODEAI_DIR` 指定独立数据根，不受影响。

开发调试时启动接入器会走启动写入守卫：开发构建（无编译期 buildId 或非编译产物）不能写部署数据目录。清掉继承的环境变量再启动：

```bash
env -u BEECODEAI_ENV -u BEECODEAI_DIR bun run dev
```

Windows PowerShell：

```powershell
Remove-Item Env:BEECODEAI_ENV,Env:BEECODEAI_DIR -ErrorAction SilentlyContinue
$env:BEECODEAI_ENV="dev"; $env:BEECODEAI_DIR="$env:TEMP\beecodeai-dev"; bun run dev
```

运行期发布文件（`daemon.runtime.json`）由接入器在启动时发布一次，之后每个 30 秒状态上报周期自愈：文件被外部删除、被同实例端口错误覆盖、或属于已退出实例时重写；另一个活实例正在使用时让出，不抢文件。
