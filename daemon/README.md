# 艺爪编程 Daemon

艺爪编程 Daemon 是单台 Computer 上的执行 owner。它持有本机 workdir、Runtime Worker、资源隔离、Message Store，以及 Session 与 Runtime 原生会话的不可变 continuation checkpoint；Computer、Agent、Repo、Task、Event、Session 产品状态及权限关系由 Server 持有。

Daemon 不提供 APP/中心 CRUD、APP 事件长连接、附件代理或 legacy fallback。Agent CLI 的 Task/Comment/Memory/Collection/中心附件等业务命令直连 Server；本机 Runtime、Session 进程、Git 状态、资源与 heavy 命令直连 Daemon。

## 环境与启动

需要 Bun（版本见仓库根 `.mise.toml`）。

```bash
bun install --frozen-lockfile
bun run build
bun start
```

开发入口：

```bash
bun run dev
```

Daemon 监听端口不再固定：启动缺省由 OS 随机分配，实际端口写入本部署数据根的 `daemon.runtime.json`（不含 secret），CLI `daemon status` 缺省据此定位本部署。同一主机可并存多个部署：`daemon install --deployment <代号> [--port <n>]`（`--deployment` 必填）为每个部署派生独立的 systemd 服务/launchd plist、数据根和二进制；缺省不写端口，显式 `--port` 才固定。`daemon status [--port <n>]` 可显式指定端口。`HOST` 可覆盖绑定地址；`BEECODEAI_ENV` 标识当前部署并选择隔离的数据目录，`BEECODEAI_DIR` 仅用于开发与测试中的明确数据目录覆盖。

Computer 身份和 Server 地址只在 Daemon 启动时从数据目录的 `daemon-config.json` 读取；修改后需要重新执行安装或重启 Daemon，不支持运行期热加载。

```bash
# 本地开发（仅 BEECODEAI_ENV=dev）
BEECODEAI_ENV=dev bun run dev:configure -- \
  --computer-id '<Server 分配的 computer_id>' \
  --server-url 'http://server.tailnet-name.ts.net:9630'
```

安装时 Daemon 用配置码调用 Server `POST /api/daemon/computer/enroll` 完成 enrollment；每次 enrollment 都签发新 Token，旧 Token 立即失效、旧隧道断开；启动后 Daemon 主动出站连接 Server `/api/ws/daemon` 建立反向 WS 控制隧道，并以 `/api/daemon/computer/verify` 就绪探测与 `daemon/computer/heartbeat` 心跳维护注册态。Server 不回调本机地址，因此不需要固定的 `daemonUrl`。`serverUrl` 应使用 Server 的 Tailscale IPv4 或 MagicDNS 地址，不能在容器部署中使用 `127.0.0.1`。Daemon 不生成 Computer、Task 或 Session 产品 ID。

## API

Daemon 主 listener 接受固定 `POST /api/daemon/...` execution routes，并提供唯一的无参数状态入口 `GET /api/daemon/status`。execution route 清单见 `src/wire/methods.ts`，路由注册见 `src/router-setup.ts`；表外路径返回 404/MethodNotFound。

主要分组：

- `GET /api/daemon/status`：返回 daemon 自身 `computerId`、当前进程 `instanceId`、构建信息和本机诊断状态；Server 使用返回身份判断 endpoint 是否属于当前 Computer 实例
- `/api/daemon/session/*`：会话生命周期、消息与事件流、运行现场、凭据与代码库准备
- `/api/daemon/runtime/*`：Runtime 安装、资源、运行信息、用量、Provider 自检与模型性能
- `/api/daemon/heavy/*`：重负载的启动、列表与停止
- `/api/daemon/pullRequest/*`：仅供 Server 调用的瞬时本机 workdir 执行，不保存 PR 产品事实
- `/api/daemon/workfile/*`：确认当前 Session execution workdir 内的普通文件，并按 Server 保存的 canonical path 实时流式读取；路径和正文不进入日志
- `/api/daemon/runtimeWorker/*`：Runtime Worker 回调；gate/Worker 始终携带 Daemon 分配的 `workerInstanceId`，gate 的 `attach` 上报 direct-child PID，Worker 的 `bootstrap` 上报 Session ID、instance ID 与 control port
- Runtime Worker 独立 loopback listener 使用 `/api/worker/{action}` 私有控制面

`daemon/heavy/start` 的严格请求为 `{ name, argv, cwd, env }`。CLI 发送调用点的原始 argv、绝对 cwd 和字符串环境；Daemon 删除 canonical Session context 及对应 wrapper PATH 后，用同一份 cwd/PATH/env 做 executable 解析、readiness 与 spawn。它不会读取 Daemon service PATH，也不会重新运行 login shell。Provider 与普通环境变量按调用方值保留。

Message 正文只通过 HTTP page 与 SSE replay→live 暴露：

```text
POST /api/daemon/session/messages
POST /api/daemon/session/messagesStream
```

显式附件 upload/get/download/delete 由 CLI 或 Server 直连 Server，Daemon 不下载、不缓存附件，也不提供附件 HTTP proxy；Agent 需要读取附件时执行 `beecodeai attachment download --ref <ref> --output <path>` 按需下载。

Workfile 是 Agent execution workdir 内文件的实时路径引用。CLI 使用 `beecodeai workfile create --file <path>` 创建 `mention://workfile/<computerId>/<fileId>.<ext>`，使用 `beecodeai workfile download --ref <ref> --output <path>` 下载当前内容。下载前先取 `workfile/get` 元数据：返回 `canonicalPath` 说明文件就在本机，CLI 用与 Daemon 读取共用的 `openCurrentWorkfile` 校验后直接复制本机文件，正文不经过 Server；文件在另一台电脑时仍由 Server 实时中转。文件被修改后同一引用读到新内容，删除、移动或 Computer 离线时明确不可用。

## 持久化

Daemon SQLite 业务 schema 只包含：

```text
sessionCheckpoints(sessionId, taskId, agentId, runtimeType, runtimeSessionId, lastConsumedEventId)
```

`taskId`/`agentId` 只是不随 Session 生命周期变化的归因维度；Daemon 不复制 Task membership、desired/last-status 投影或中心 Session 行。`runtimeType`/`runtimeSessionId` 首次 Runtime 启动成功后原子绑定，此后不可更改；事件游标只单调推进。Message Store 使用每 Session 既有独立 schema，仅用于内部观测，不决定 Runtime 原生会话能否恢复。Daemon 不保存附件正文副本。

fresh install 运行 checkpoint-only migration：数据库只允许存在 `__drizzle_migrations`、`sessionCheckpoints` 及其身份索引；同名异构、未知对象或错误 checkpoint DDL 均 fail closed。

## Production 安装

正式安装只消费发布目录里的对应平台裸制品（`beecodeai-<platform>-<arch>` 与 `beecodeai-desktop-<platform>-<arch>`），目标机不需要 Node.js、Bun、源码或 `node_modules`。推荐用 Server 生成的一行命令（webapp 安装面板，或 `curl -fsSL '<serverUrl>/install.sh' -o /tmp/beecodeai.sh && bash /tmp/beecodeai.sh --config '<配置码>'`）；手工安装时把两个制品命名为 `beecodeai` 与 `beecodeai-desktop` 后运行：

```bash
./beecodeai daemon install --deployment <代号> --config 'beecodeai_<Server 生成的配置码>'
```

配置码由 Server `computer/installConfig` 返回，Linux、macOS、Windows GUI 和 Windows 静默安装使用同一个值。Linux 安装 systemd 服务；macOS 通过 root-owned system LaunchDaemon 以安装用户身份运行；Windows 每个部署使用该代号构建的独占 Setup（Velopack `packId=BeeCodeAI-Desktop-<代号>`，安装到 `%LOCALAPPDATA%\BeeCodeAI-Desktop-<代号>`；daemon 固定在 `%LOCALAPPDATA%\BeeCodeAI-<代号>`，Scheduled Task `BeeCodeAI Daemon <代号>` 执行 `current\beecodeai-desktop.exe supervise-daemon`），安装完成后在主界面粘贴配置码，也可用 `beecodeai-setup-windows-x64.exe --silent` 完成安装，再执行 `daemon install --deployment <代号> --no-start --config <配置码> --desktop-executable <current\beecodeai-desktop.exe>` 写配置，最后执行 `daemon start` 启动并等待 health 与 register 收敛。Windows 登录后由当前用户 Scheduled Task 启动桌面端，Daemon、Worker 和 Runtime 子进程由 Job Object 统一回收。

已有有效配置时，Linux/macOS 重跑 `./beecodeai daemon install --deployment <代号>`（非 root 时会自行 sudo/su 提权，安装用户取自 SUDO_USER），Windows 无配置参数重跑 Setup，即可在不 enrollment、不改写配置的情况下升级完整程序。macOS 全新无配置安装把二进制与 `/Library/LaunchDaemons/com.beecodeai.daemon.<代号>.plist` 落盘，但 `launchctl disable system/<label>`，避免重启后无配置 crash loop；之后再次运行 `./beecodeai daemon install --deployment <代号> --config <配置码>` 完成配置、enable + 启动。现有配置内容无效时，不带 `--config` 的安装明确失败。不支持手工覆盖单个 Daemon 二进制进行升级。

Windows 桌面端窗口壳、平台适配与 Velopack 安装器是此 Daemon 的独立子工程，源码位于 [`desktop/`](./desktop/)。它不构成仓库的第四个产品，也不与 Daemon 主工程的 Bun 工具链合并。

每个部署安装一个 systemd 服务（`beecodeai-daemon-<部署代号>`）或 macOS LaunchDaemon（`/Library/LaunchDaemons/com.beecodeai.daemon.<部署代号>.plist`），由 system domain 开机加载，即使安装用户未图形登录也以该用户身份运行。`stop` 只停止当前启动周期，重启系统后恢复自启；长期停用使用 `beecodeai daemon uninstall`，卸载系统定义与部署目录内的二进制但保留配置、DB 与 tasks。依赖已解锁登录钥匙串、GUI session、登录后 ssh-agent 或挂载卷的 Runtime 能力仍按真实探测报告，Daemon 在线不代表这些能力可用。Windows 每个部署由当前用户 Scheduled Task `BeeCodeAI Daemon <部署代号>` 常驻运行。完整构建、路径、Windows 命令和安装后验收见 [`../docs/release-build.md`](../docs/release-build.md)。

## 开发与验证

```bash
bun run test:unit
bun run test:integration
bun run test:full
bun run lint
bun run typecheck
bun run build
bun run db:check
bun run check
```

`test:unit` 不构建产物，运行纯逻辑与隔离测试；`test:integration` 构建一次，先验证
构建与测试运行器合同，再运行真实 Git、外部命令、Worker 和进程生命周期测试；
`test:full` 构建一次并顺序运行合同、unit 与 integration，`bun run test` 与它等价。
三层命令都有总超时，超时会终止本次命令创建的进程组并返回非零。
`bun run check` 顺序执行 format:check、lint、typecheck、db:check、verify:file-encodings 与 test，是提交前的聚合门禁。

`db:check` 在隔离临时目录重新生成 migration 并与当前 `drizzle/` 逐文件比较，不依赖 Git merge-base。

删除或重命名文件后，可在提交前检查仓库内是否仍有旧路径的固定字符串引用：

```bash
bun daemon/scripts/check-deleted-path-references.mjs --staged
```

CI 应传入明确的目标提交和变更提交：

```bash
bun daemon/scripts/check-deleted-path-references.mjs --base <target-sha> --head <source-sha>
```

命中会打印文件和行号并返回非零；普通修改、新增文件和未跟踪文件不会触发检查。

Runtime/Worker、cgroup、resume 和 Message Store 的专项 verifier 见 `package.json` 的 `verify:*` scripts。新增 Runtime 的统一 definition、L1 fixture 与 L2 制品验证流程见 [docs/runtime-adapter-onboarding.md](docs/runtime-adapter-onboarding.md)。资源隔离说明见 [docs/resource-guard.md](docs/resource-guard.md)，Message Store 说明见 [docs/message-store.md](docs/message-store.md)，会话 turn/终态生命周期事实（TurnStarted / TurnEnded / SessionTerminated 与按代不变式）见 [docs/session-lifecycle-facts.md](docs/session-lifecycle-facts.md)。

## Task 存储与 Workdir Cache

Daemon 不需要配置存储后端。它从 `BEECODEAI_DIR/tasks` 向上检查最近存在祖先；仅当 Linux 文件系统是 Btrfs、`/usr/bin/btrfs` 可执行、挂载含 `user_subvol_rm_allowed` 且 Task 根可写时，才以 Daemon 用户为每个 Task 创建子卷。其他环境（包括 ext4）使用普通目录，不需要 `btrfs-progs`。Daemon 日常运行不调用 sudo，也不需要任何 Btrfs sudoers 规则。

Btrfs Task 生命周期只使用当前用户可执行的 `subvolume create`、`inspect-internal rootid` 和 `subvolume delete --commit-after`。删除顶层 Task 子卷遇到内部嵌套子卷时，Daemon 会在该 Task 根内识别子卷根并按最深优先顺序删除，再重试顶层删除；不依赖普通用户可能无权执行的 `subvolume list`。删除命令成功表示删除事务已经提交；数据块由文件系统后台回收，容量页展示实时可用空间，不承诺路径删除后物理空间立即全部回升。普通用户无法执行 `subvolume list` 时，资源页会把子卷 inventory 明确显示为 `unavailable`，不会影响 Daemon、Session 或其他资源数据。

Workdir Cache 始终保存为目录，Linux 统一使用 `cp --reflink=auto -a` hydrate，macOS 使用 APFS clonefile（`cp -c`，不支持克隆时自动回退普通复制）。Btrfs 等支持 reflink 的文件系统共享数据 extent；ext4 会执行普通复制，因此每个 workdir 的 cache outputs 会线性占用磁盘空间。无 CoW 时 Daemon 会在复制前按 outputs 的实际分配量检查磁盘阈值，容量不足则保留 source-only workdir，不发布半成品。

init.sh 与 Workdir Cache 依赖 POSIX shell（Linux bash / macOS zsh）；Windows 不执行 init.sh、不尝试 Workdir Cache，只拉取源码，Agent 需要自行安装依赖。这是明确预期，不是失败。

真实文件系统验证需要传入隔离数据目录：

```bash
BEECODEAI_DIR=/path/on/btrfs bun run verify:task-cleanup-btrfs
BEECODEAI_DIR=/path/on/ext4 bun run verify:task-storage-ext4
```
