# 安卓客户端：后台策略与网络

本文说明安卓标准版（客户端）和主机版（手机服务端）在后台行为上的差异，以及用 Tailscale 访问 Server 时的已知网络现象。

版本要求：标准版 Android 8.0+（API 26，由 in-app browser 依赖决定）；主机版 Android 9.0+（API 28，内置 Bun 运行时要求）。主机版 APK 不会安装到低于 9.0 的设备。

## 标准版：纯客户端，不常驻

- 标准版只连接一个外部 Server，没有本机 Server、本机 Daemon 或 `LocalRuntime`；任务与 Agent 在 Server / Daemon 上运行。
- 退到后台后，App 进程可能被 Android 冻结或回收，WebSocket 断开；这是预期行为，不是故障。
- 回到前台时，`app-lifecycle` 的 `resume` 触发 `agent-client` 的 `reconnectNow('foreground')`，立即重连；重连后会话订阅按 `lastSeq` 续传，App 数据重新拉取，断网期间的消息不会丢。
- 因此标准版没有前台服务、常驻通知和通知权限申请。附件下载由系统 `DownloadManager` 继续，不依赖 App 进程。
- 取舍：后台进程被回收后可能冷启动回首页，当前页面状态可能不保留；任务/会话数据在 Server，不会丢。

## 主机版：本机服务器，继续常驻

主机版启动本机 Server 与 Daemon，需要前台服务、通知与唤醒锁；这部分见 `RuntimeSupervisorService` 与「本机服务器」页的「后台运行」卡。两版差异由 edition 决定，不是用户设置。

## 主机版：多个构建并存

同一台手机可以同时装多个主机版（prod、qa、任务构建等），每个构建跑自己的 Server、PGlite 数据库（PG wire）、Meilisearch 和 adb server。端口是设备级资源，靠下面三段 + 内部池分开。

- prod 独占：Server 9630–9729、PGlite 数据库（PG wire）5432–5531、Meilisearch 7700–7799、adb 5037–5136；其他构建不得使用（端口段常量名沿用 `POSTGRES`，实际是 PGlite）。
- qa：Server 9730–9829；其它 deployment：Server 9830–10829（部署代号哈希到 1000 个槽位，9830+slot）。
- 非 prod 内部端口统一在 prod 之上：PG 5532–5631、Meili 7800–7899、adb 5137–5236；每次启动从 5532 / 7800 / 5137 往后找空闲，不落盘。
- 只有 Server 会持久化：首次启动在区间内选一个空闲端口；选定值与首选不同时写 `files/data/ports.json`（内容只有 deployment + server，原子替换）。之后优先沿用选定值，**即使首选空闲也不搬回**；选定端口被别人占时删掉文件，从首选重新选。
- 端口只在服务启动时解析一次（监护人进程里），运行中不重新绑定。地址变化时本机页显示「端口 X 被占用，已改用 Y」，接入器配置同步；地址变化可能需要重登一次（会话 token 未迁移）。
- `ports.json` 不在备份白名单里；恢复备份后没有这个文件，走首选。写失败只记日志，本次仍用选中端口。
- `dev` 不是可用部署代号；开发构建用稳定的有效代号（例如 `debug`）就会得到稳定的 Server 槽位。
- adb server 端口通过 `ANDROID_ADB_SERVER_PORT` 注入运行环境，daemon 和 Agent shell 共用；端口只在监护人进程 `:supervisor` 里解析一次（`RuntimePorts.current()`）。接入器不再由 App 拉起进程：`:supervisor` 把算好的 env 随 Intent 交给 `:daemon`，所以不存在「接入器拿着旧端口」的第二份推导。
- 受管进程：`:supervisor`（监护人：前台服务 + 通知 + 命令端点 + 备份编排）、`:server`（libbun 跑 Server bundle）、`:database`（libbun 跑 PGlite + 官方 PG wire，只监听 127.0.0.1）、`:search`（Meilisearch）、`:daemon`（接入器，libbun 跑 daemon bundle）、`:browser`（隐藏 WebView）都是清单里声明的 `android:process`，由 AMS 管理，不计入 Android 12+ 的幽灵进程名额。`:main` 只持有 UI 与命令通道；`:supervisor` 用 `bindService` 绑五个子进程（只 bind 不 start，绑定即生命周期边：`:supervisor` 被杀时子进程一起销毁，不留孤儿）。五个子进程共用同一套受管连接（`ManagedProcess`）：断开后只重拉一次，第二次断开就停下（重拉、重拉失败、放弃重拉都写 `runtime-spike.log`）；失败语义按组件区分——`:server` 失败置服务失败并停接入器，`:database` 失败只标「数据库不可用」（服务仍运行、接入器不停），`:search` 失败只降级。组件真的坏了（数据库进程不在 / 连不上、搜索不可用、接入器已停止）时，「本机」页对应那一行出现「重启」，只重启这一个子进程，不动 Server 与其它组件；正常与启动过程中（初始化中、接入中）不出现按钮。`:database` 另有心跳看护：Bun 每 2 秒写一次 `data/tmp/pglite.heartbeat`，`:supervisor` 每 5 秒 stat 一次，60 秒没有新写入就杀掉 `:database`，再由绑定断开触发同一次重拉；看护自己的两次检查若相隔超过 30 秒（App 被系统冻结或设备休眠），本轮跳过、从醒来重新计停滞基线，避免拿冻结前的旧心跳误杀。重绑后按新进程重新计启动宽限，kill 优先用 Binder 拿到的当前 pid。`runtime.pids` 只用于清理 App 真正拉起的原生子进程；这些受管进程不在其中。
- **数据库只有 1 个连接**：`:database` 的 PGlite 走官方 PG wire，单连接是协议安全的硬不变量（多连接会让扩展协议消息串包），Server 侧的池上限也被钉成 1。因此 Server 代码有两条硬约束：① 事务里必须用事务句柄 `tx`，不能再用池句柄查库（会占住唯一连接，直到 10s 连接超时后 500）；② 事务不能跨越 Gitea 等网络请求（同样会占住连接，把别的请求拖到超时）。这类缺陷默认池（5）下看不出来，只能靠 `BEECODEAI_SERVER_DATABASE_POOL_MAX=1` 的形态验证（夜间 CI 有一步单连接业务套件，`server/src/db/database.ts` 的 `ServerDbHandle` 与 `gitea-push-mirror-lock.ts` 是落地位置）。
- 本机页地址、PUBLIC_URL、健康检查跟随 Server 端口；Web 侧从原生状态的 `server.loopbackUrl` 读取，不写死 9630。
- 接入器回连不走 PUBLIC_URL（PUBLIC_URL 只给其他设备访问用）：主机版恒用 `http://127.0.0.1:<当前 Server 端口>`，启动时把老配置里的公共地址归一到回环；「接入已有服务器」模式仍用远程服务器地址。
- 设备级边界：adbd / 无线调试目标是设备共享的，多个构建各自配对；物理屏幕同一时刻只有一个 App 在前台；同一 App 在工作资料/多用户里会算到同一段，不支持两个用户同时运行同一主机版。
- 代码：`RuntimePorts`（区间/选定端口/内部扫描）、`LocalAddresses`（带端口的地址）、`LocalRuntimePlugin`（`loopbackUrl`/端口提示）、`RuntimeEnvironment.build`（adb 端口）、`daemon/src/services/login-shell.ts`（Agent shell 透传）、`webapp/src/services/local-runtime.ts`（动态回环地址）。

## 主机版：开机自启

「本机」页的「后台运行」卡有「开机自启」开关（默认关）。开启后，系统在手机重启（解锁后）或应用更新时把本机服务/接入器拉起来，不用再打开 App 点启动。

- 系统可能拦自启动：MIUI 等机型的开关在系统「应用信息」里；华为在「手机管家 → 应用启动管理」里（关闭自动管理后允许「自启动」和「后台活动」）。开关打开时，界面按平台把用户带到对应入口：华为打开手机管家，其余打开应用信息；只在 EMUI 13 实测，其他版本可能不同。
- 用户点「停止」或「退出当前服务器」会同时关闭开关；失败页的「重启服务」和备份导出不会。
- 开关只在监护人进程 `:supervisor` 读写：状态读取、开关写入（`setAutoStart` 命令）、开机/更新广播（`BootReceiver` 声明在该进程）都在这里。偏好是进程内缓存、不跨进程同步，从别的进程读写会拿到启动时的旧值——本功能第一版就是因为广播和写入在 `:main`、状态在 `:supervisor`，开关永远显示关。
- 边界：非 direct-boot 应用在解锁后才收到开机广播；强行停止（应用信息 → 结束运行）后系统不再投递，直到再次打开 App。
- 代码：`BootReceiver`（开机/更新广播）、`AutoStart`（开关存储）、`RuntimeSupervisorService.hasUsableDaemonConfig`（接入配置判据）、`LocalRuntimePlugin`（`autoStart` / `setAutoStart` / `openAutoStartSettings`）、`LocalSettingsIntents`（`autoStartPlatform` 与设置页 Intent）。

## 主机版：接入器版本与更新

主机版的接入器和内置 Server 来自同一个 APK，构建号相同；运行时文件由 APK 资产恢复（`RuntimeInstaller`），单独替换接入器没有制品，也会在下次启动被还原。

所以主机版不调用 `daemon/desktop/sync`，桌面那套自动升级（Linux / macOS / Windows 的 host 每 60 秒同步）不覆盖它。电脑表里的 `daemonInstalledBuildId` / `daemonSyncStatus` / `daemonLastSyncAt` 对安卓保持为空是预期，不是缺数据；验收时不要按桌面口径检查这三个字段。

- 版本展示：在线时电脑页读 `computer/status.buildId`（接入器实际运行的构建号）；离线时显示「暂不可获取」。接入器落后服务器时，电脑详情页给「随 App 升级」说明，不显示独立升级入口。
- 更新方式：从官网下载新的主机版 APK 覆盖安装（签名一致、versionCode 递增时系统允许），手机上的数据保留；接入器和内置 Server 一起换新，不会出现一个 App 里两个版本。
- 每日运行统计不受影响：它按 `computers` 行计数、按隧道判在线，上报内容不含单机接入器版本。

## 主机版：数据存在哪、怎么备份

主机版的全部数据都在 App 私有目录 `/data/user/0/<包名>/files/data` 下：数据库目录 `home/pglite`（PGlite）、附件 `attachments`、会话与接入器 `daemon/`、服务端身份与密钥（`server-secret`、`server-id`、`bootstrap-code`、`host-mode`）。旧版本的 `home/pgdata` 保留、不读、不删。**卸载 App 或清除数据会把这些全部删掉**，系统没有卸载前提醒的钩子。

「本机」页的「数据备份」卡提供一键导出：

- 备份包含：`pg_dump` 导出的纯 SQL（归档内 `postgres.sql`，可恢复到 PGlite 与 PostgreSQL 17/18）、附件、会话消息（`daemon/beecodeai-dev.db` 与 `session-stores/`）、服务端密钥、`home/.ssh`。
- 不包含：运行环境、搜索索引、构建缓存、日志、任务工作区（代码 clone）和任务级凭证文件；恢复后工作区需要重新拉取。
- 文件写到手机公共下载目录 `下载/BeecodeAI/backup-<yyyyMMdd-HHmm>.enc`，用 OpenSSL 兼容的 AES-256-CBC（PBKDF2-HMAC-SHA256，200000 次）加密；密码不保存。
- 导出会先停本机服务与接入器，导出结束后恢复；正在运行的任务会被中断。每次导出都新起一个 `:database`，导出结束进程销毁，不把 pg_dump 的会话副作用（prepared statement、被清空的 `search_path`）留给业务连接。
- 卸载 App 不会删除公共下载目录里的备份文件。

恢复不在产品内：App 读不到公共下载目录里的文件。需要恢复时由内部工具或测试/调试包按下面的命令处理（只证明备份内容完整，不代表正式包有用户可自助恢复的入口）：

```bash
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -md sha256 \
  -in backup-20261126-1500.enc -out backup.tar.gz
tar xzf backup.tar.gz
# 停 App 后：
# 1. 解包 runtime/db/seed.tar.zst（构建期种子，27 张表已建）成一份新的数据目录；
#    按 tar 条目解开即可，目录条目要保留（pg_wal/archive_status 等空目录是启动必需的）：
#    zstd -dc runtime/db/seed.tar.zst | tar -x -C <新数据目录>
# 2. 用 :database 打开这份副本（不要用空目录：空目录会跑 initdb，真机峰值 ~900MiB）
# 3. 灌入未过滤的 postgres.sql
psql -h 127.0.0.1 -p <port> -U postgres -d postgres \
  -v ON_ERROR_STOP=1 -f postgres.sql
# 4. 停掉恢复用的 :database，再启动 App（新进程会话干净）
```

- 恢复基线是**种子 zip 解出来的副本**，不是空目录：dump 带 `--clean --if-exists`，会先删表再建。首启的自动初始化也是解这个 zip（`DatabaseRuntime.ensureSeeded`），解完会校验 `PG_VERSION=18` 与 `global/pg_control`，缺任一项就报「种子不完整」而不启动 `:database`。
- 种子只用于跳过真机 initdb：Server 启动时仍会补齐缺失的迁移（`migrateServerDatabase`），所以改迁移不需要重建种子；旧种子只在它的迁移链是当前链前缀时可用。
- 目标 PostgreSQL 版本 17/18；psql 需支持 `\restrict`（16.16 / 18.7 实测可用，APK 自带 18.7）。
- 不要把 `\restrict` / `\unrestrict` 按行过滤：`--inserts` 的文本保留真实换行，数据行可能以它们开头，按行过滤会删数据。

代码位置：`webapp/android/app/src/server/java/com/beecodeai/app/server/BackupJob.java`（状态机与导出顺序）、`BackupArchive.java`（清单/tar/加密；接入器主库名跟随 APK 部署代号 `beecodeai-<代号>.db`，导出与容量估算共用同一清单）、`BackupOutput.java`（下载目录与相册目标）、`BackupDump.java`（pg_dump）、`BackupSizing.java`（容量估算）、`BackupFiles.java`（下载目录里的落盘与改名规则）、`BackupHost.java`（导出与运行时的接缝）、`LocalRuntimePlugin.java`（`exportBackup` / `getBackupStatus` / `cancelBackup`）、`webapp/src/pages/local/data-backup.tsx`（界面）。

导出状态只在 `:supervisor` 进程内存里，不落盘：进程被杀这次导出就结束（备份不能续跑），下次打开 App 重新导出。进程启动时清掉上次留下的残骸——导出独占的 `data/tmp/backup/`、没写完的输出（Android 10+ 是用户看不到的 pending 条目；8/9 是 `下载/BeecodeAI/backup-*.part`）——清理在 `onCreate` 同步跑完再开放命令通道，不会删到正在写的文件。

## Tailscale 网络

Tailscale 在 Android 上以系统 `VpnService` 运行。设备深度休眠、切换网络或 Tailscale 自身重连时，隧道可能短暂不可用。此时从后台回到 App：

- 会先看到「重连中」；
- 第一次 WebSocket 建连尝试最多 3 秒，失败后按 1/2/4/8… 秒退避重试；
- 隧道就绪后通常很快恢复（真机实测：隧道恢复后回前台约 1 秒重连成功）。

这不是 WebSocket 客户端能提前解决的问题，也不应该靠标准版常驻前台服务来掩盖：常驻服务只能让后台连接不断，不能保证 Tailscale 隧道一直可用。`@capacitor/network` 只看系统活动网络的传输类型（Wi-Fi / 蜂窝 / unknown），不提供「Tailscale 隧道是否就绪」的信号；恢复靠 `resume` 后的重连和 WebSocket 重试。

## 用户会看到什么

- 从后台回到 App 时，顶部连接状态可能短暂显示「重连中」，随后变「已连接」。
- 如果一直「重连中」：先确认系统 Tailscale 已连接、服务器地址没变；再用浏览器打开同一地址，确认 Server 是否可达。
- 标准版不再显示「保持与服务器的连接」常驻通知；升级后系统通知设置里的旧「保持连接」渠道会被清理。

## 排障顺序

1. 系统 VPN / Tailscale 是否已连接（状态栏 VPN 图标）。
2. 服务器地址是否是当前 Tailscale IP 或 MagicDNS 名称；地址变了会连不上。
3. 用浏览器打开同一地址，区分「Server 不可达」和「App 连接问题」。
4. 「我的」页连接状态、诊断日志；日志里看 `[connection]` / `[lifecycle]` 时序。

## 可放到文档站 FAQ 的文案

**手机客户端回到前台后显示「重连中」？**

手机客户端退到后台后不会一直保持连接，回到前台会自动重连。使用 Tailscale 时，手机的网络隧道可能需要几秒钟恢复；这期间显示「重连中」是正常的，等它恢复即可。如果一直连不上，先确认 Tailscale 已连接、服务器地址没变，再用浏览器打开同一地址试试。

## 接收分享：从别的 App 分享内容到任务

标准版和主机版都接收 Android 系统分享（`ACTION_SEND` / `ACTION_SEND_MULTIPLE`）：
文字、链接、图片、文件，一次多个。点任务行后内容写进该任务的输入框，**由用户自己点发送**，
App 不自动发评论。

链路：

1. 系统把分享交给 `MainActivity`（`singleTask`）。冷启动走 `onCreate` 的 `getIntent()`，
   运行中走 `onNewIntent`；两者都先存进 `pendingShareIntent`。
2. `ShareTargetPlugin` 只解析元数据（文字、`content://` URI、文件名、MIME、大小），
   **不复制、不读取文件**，保存为 pending 并通过 `shareReceived` 通知网页侧。
3. 网页侧 `ShareToTaskHost` 打开「分享到任务」面板（`ShareToTaskPanel`）：
   搜索 + 任务列表（直接复用 `TaskCard`）。**面板不预览内容**——内容马上会在任务输入框里出现，
   那才是真正的确认点；顶部预览只会白白占掉三分之一屏。
4. 点任务行：内容交给 `share-target-store`，导航到该任务；任务页按 `taskId` / `location.key`
   消费交接项，文字追加到输入框；≤10 MiB 的文件读成 `File` 走附件上传，>10 MiB 直接以流式源
   （`contentUriSource`）进大文件队列，边读边传。

几个容易踩的点：

- **不能只靠组件挂载消费**：`TaskDetail` 在 `/tasks/:id` 之间跳转会复用组件，
  要按 `taskId` / `location.key`（以及交接 store 的 version）触发，否则「A 页分享给 B」会丢内容。
- **追加不要整段重设输入框**：上传中/失败的附件节点不在 Markdown 里，重设会清掉占位。
- **大文件不再整段读进内存**：`large-file-upload-store` 的输入是 `UploadSource`（`webapp/src/services/large-file-source.ts`），
  `contentUriSource` 用 `fetch(Capacitor.convertFileSrc(uri))` 的流按 8 MiB 顺序读，内存不随文件大小增长。
  Capacitor 的本地服务只回 206 头、不真 seek（`accept-ranges` 为空），所以续传是「重开流 + 丢掉前 offset 字节」。
- **读取失败分两类**：第一次读不出来按可恢复处理（`SourceReadFailed`，抽屉里可手动重试）；
  同一个任务重试后仍读不出来，升级为 `SourceGone`，提示「源文件已不可读，请重新分享」。
- **未知大小在面板就拦**：`OpenableColumns.SIZE` 是可选列，云盘/远程存储、SAF 虚拟文档可能不返回（插件兜底 `-1`）。
  `normalizeSharedSize` 把缺失 / `-1` 归一成 `null`（**0 字节是合法空文件，不算未知**），
  点任务时提示「无法确定「文件名」的大小，请改用任务电脑上的文件」，留在面板。
- **调试包里的复现来源**：`src/debug` 注册了 `NoSizeProvider`（authorities `<applicationId>.nosize`，固定 8 MiB、不声明 SIZE），
  只在 debug 构建存在。用它触发分享即可复现未知大小：
  ```
  adb shell am start -a android.intent.action.SEND -t application/octet-stream \
    -d content://<applicationId>.nosize/thing \
    --eu android.intent.extra.STREAM content://<applicationId>.nosize/thing \
    --grant-read-uri-permission \
    -n <applicationId>/com.beecodeai.app.MainActivity
  ```
- 面板本身不发请求（除打开时刷新一次任务列表）、不上传、不发送。

代码位置：

- 原生插件：`webapp/android/app/src/main/java/com/beecodeai/app/ShareTargetPlugin.java`
- 原生入口时序：`webapp/android/app/src/main/java/com/beecodeai/app/MainActivity.java`
- 网页侧：`webapp/src/components/share/share-to-task-panel.tsx`、`share-to-task-host.tsx`
- 交接与读取：`webapp/src/services/share-target-store.ts`、`share-target-native.ts`
- 流式输入源：`webapp/src/services/large-file-source.ts`（`UploadSource` / `fileSource` / `contentUriSource` / `normalizeSharedSize`）
- 调试用无 SIZE provider：`webapp/android/app/src/debug/java/com/beecodeai/app/NoSizeProvider.java`
- 本地过滤：`webapp/src/lib/share-target.ts`

## 浏览器控制（CDP）

独立 `:browser` 进程里跑一个系统 WebView，用应用私有虚拟显示器渲染，**不出现在屏幕上**，通过本机回环端口把标准 CDP 交给 App 环境里的程序。APK 不增加浏览器体积。主机版和接入器模式都绑定这个服务。

- 命令：`browser start / acquire / release / close`（技能 `android-browser`）。只有管理动作，页面操作由调用方用标准 CDP 自己做。
- 入口：`browser start` 输出的 ws 地址（浏览器级 CDP 端点，`?token=` 是实例凭证）。http 入口（`browserURL`）不可用：它拿到的是不带 token 的地址。
- 占用：`acquire` 记 holder（`agent-<agentId>/task-<taskId>`），有 CDP 流量就续期；没人占用且没有流量 5 分钟后实例自动关闭。被占用时可加 `--force` 强取。
- 数据：cookie、localStorage、登录态持久化；实例关闭后重建是 `about:blank`。
- 视口：默认 = 手机屏幕物理分辨率（物理 = `Display.getMode()` 的 physical 宽高，CSS = 物理÷2、DPI 320、截图 = 物理尺寸）；`--width/--height` 可指定，不带尺寸时有实例就复用、没有则按屏幕建。上限 = 这台手机 AVC 编码器真正能编的尺寸：启动时用与 `startEncoder` 相同的 codec/MediaFormat 试编一次（configure → start → 释放），编不了就 `InvalidParams`。不用 `VideoCapabilities` 的声明范围——它比实际能力保守（HUAWEI 声明高 ≤ 2160，实测 2240/3376 都能编）。视口是实例属性，换尺寸要重建实例。UA 保持移动端，与视口自洽（站点给移动版单列）。
- holder 只在 `acquire` 里用于协作（别人占着报占用、`--force` 接管）；`start`/`close` 不检查 holder，换尺寸直接重建。
- 查看器：尺寸切换（服务端关流）后自动重连显示新画面，不阻塞命令；静止页面没有新帧不算断流，连续 5 次「刚拿到就结束」才停在「画面没有连上 / 重试」。能编 ≠ 能播：手机 WebView 的 H.264 解码另有边界，且因机型而异；能不能播按目标机型实测，超出时查看器走现有「画面没有连上」状态，截图不受影响。
- 边界：只有 Android 9+ 支持（进程隔离 API）；只有一个页面，不支持 `Target.createTarget`、下载、PDF、`file://`；page 级 `/devtools/page/<id>` 不可用（WebView 拒绝带 token 的 page 路径，`Target.*` 在那里返回 `Not allowed`），统一用浏览器级 ws 地址。
- 与 App UI 的调试边界：隐藏浏览器的调试开关只在本进程内生效，App UI 的 WebView 不会出现在它的 CDP 页面列表里，也连不上。UI 自己是否可调试由既有构建配置 `webContentsDebuggingEnabled: APP_ENV !== 'prod'` 决定——prod 包关闭（本次未在 prod 签名包上复验），其它代号默认开启，与本功能无关。
- App UI 的 WebView 调试：用 Playwright `_android`（见 `webapp/scripts/playwright-android/README.md`）或 `chrome://inspect`；上面的 `browser` CDP 不覆盖 App UI。
- 代价：默认视口跟屏幕走，不同机型宽度不同（要可复现就显式传 `--width/--height`）；桌面站点要宽布局就显式指定视口，不要用 CDP `Emulation.setDeviceMetricsOverride` 在截图表面上硬切（会出横向重复伪影，别指望一张拍全）。要按宽布局整页出图，按 `android-browser` 技能的切片法（按截图表面尺寸切片、clip 平移再拼）。
- 客户端兼容性跟 WebView 版本走：WebView 150 上 Puppeteer 25.19.0 / Playwright 1.62.1 实测可用；WebView 114 上 Puppeteer 连接成功但拿不到页面（`pages()` 为空）、Playwright 报 `Browser context management is not supported`，这时用 raw CDP（`Target.getTargets` → `attachToTarget` → `Runtime.evaluate`）驱动。
- 退出码：`0` 成功、`1` 用法错误、`2` 被占用、`3` 系统不支持、`4` 控制面不可达、`5` controlToken 不匹配、`6` 浏览器实例起不来（稍后重试；App 会自动恢复）。脚本按退出码分支，`--json` 输出控制面原始结果。

## 虚拟屏幕

在独立 shell 进程里建一块 PUBLIC|TRUSTED 虚拟屏（displayId 不是主屏），承载钉钉、WPS、商城这类第三方 App。虚拟屏只显示自身内容，不镜像主屏。打开主屏正在使用的应用时，系统可能把已有窗口移到虚拟屏。命令是 `screen acquire / release / close / display-id`，和浏览器共用同一个本机控制端口和发现文件 `~/.beecodeai/local-control.json`。

- `acquire`：没屏就建、占住；支持 `--timeout` 和 `--force`。
- 新屏还没有收到画面时，`GET /api/screen/frame` 返回 503 `ScreenNoFrame`，`vision screenshot` 退出码为 3。若还没打开应用，先在虚拟屏上打开应用再截图。
- `release`：只释放占用，屏留给下一个 Agent。
- `close`：销毁屏。
- 元素树按 displayId 取；`vision` 默认跟随当前任务持有的虚拟屏，没有虚拟屏时读物理屏，被别的任务占用时报占用，`--physical` 直接读物理屏。
- 锁屏/熄屏时这块屏画面冻结、点按无效；解锁由独立任务处理。
- 画面走硬件 H.264，本机页「查看屏幕」实时播放；浏览器的「查看画面」复用同一个查看器。

## 无障碍屏幕读取

主机版有一个无障碍服务（`ScreenAccessibilityService`），给 Agent 读并操作物理屏：截屏、元素树、节点动作和手势。它和 ADB 是两条独立路径，ADB 不可用或失败时由 vision 回退使用；BeanShell 通过 AIDL 直接调同一套 Android 原语。

- 服务声明在 `:supervisor`，和 `LocalControlServer` 同进程；`AccessibilityBridgeService` 同进程，把 Android 节点/窗口/动作/手势/截屏原语通过 AIDL 暴露给 `:script`。Android 11 及以上才在系统「无障碍 → 已下载的应用」里出现。服务不能自己开启自己，必须由用户在系统设置里打开；本机页的「无障碍服务」行只提供状态和入口。
- 控制面：`GET /api/screen/accessibility/{status,capture,tree}`，鉴权沿用 `controlToken`。`status` 返回 `supported/enabled/connected/gestures/width/height`；`capture` 返回 PNG；`tree` 返回 `{nodes:[...]}`，字段与 vision tree 一致。写操作不新增 HTTP，只走 `:script` 的 AIDL。
- CLI：`vision screenshot/tree --physical` 先走 ADB；ADB 失败时改用无障碍。输出 `source`：`adb`（物理屏经 ADB）、`accessibility`（物理屏经无障碍）、`virtual`（虚拟屏）；screenshot 和 tree 同口径。两条都失败时 stderr 同时给出 ADB 和无障碍的原因。
- 系统限制：两次截图至少 333ms（服务串行并留 350ms 间隔）；安全窗口和息屏通常返回全黑图而不是错误；锁屏只能看到锁屏和通知。`isAccessibilityTool=true` 让服务能读 Settings 等敏感窗口。
- 本机页在「设备控制」卡增加「无障碍服务」行；开启方法放在详情弹层，不在卡片里长文展示。服务模式和接入已有服务器模式共用这张卡。

## 代码位置

- 标准版生命周期与重连：`webapp/src/services/app-lifecycle.ts`、`webapp/src/services/agent-client.ts`
- WebSocket 建连超时/退避：`webapp/src/lib/sdk/ws-transport.ts`
- 标准版原生入口（无前台服务）：`webapp/android/app/src/main/java/com/beecodeai/app/MainActivity.java`
- 前台服务 / 监护人进程（主机版、接入器模式都跑它）：`webapp/android/app/src/server/java/com/beecodeai/app/server/RuntimeSupervisorService.java`
- 隐藏浏览器服务（控制 API、CDP 桥、虚拟显示器）：`webapp/android/app/src/server/java/com/beecodeai/app/server/AgentBrowserService.java`（壳：生命周期/租约/看护）、`BrowserControlServer.java`（监听与三条特殊路径）、`BrowserControlProtocol.java`（HTTP 与 `Request`/`ApiException`）、`BrowserCommands.java`（命令语义）、`BrowserInstance.java`（WebView/虚拟屏）、`BrowserViewer.java`（H.264 与 fMP4）、`BrowserCdpBridge.java`（CDP 透传）、`BrowserEncoderProbe.java`（编码探测）、`BrowserInternalFile.java`（内部通道文件）
- 隐藏浏览器命令：`deploy/android-runtime/browser/browser.mjs`；技能：`deploy/android-runtime/skills/android-browser/SKILL.md`
- 虚拟屏幕服务与 vtree 源码：`deploy/android-runtime/screen/`、`deploy/android-runtime/vision/vtree/`；命令：`deploy/android-runtime/screen/screen.mjs`
- 本机控制面：监护人进程 `LocalControlServer`（唯一对环境的控制端口）；技能：`deploy/android-runtime/skills/android-device-control/SKILL.md`

## BeanShell（Android 14+）

主机版内置 BeanShell 3.0，Agent 可以写 Java 代码直接使用 App 的 context 和公开 Android API。默认开启，没有开关/卡片/偏好；Android 14（API 34）以下不启动 :script，CLI 报「需要 Android 14 及以上」。

- 进程：独立 :script，由 :supervisor 用 ManagedProcess 绑定；只提供 Binder，不监听 HTTP。Binder 只传 codePath/resultPath/jobId/cwd/timeout，脚本和结果走 App 私有临时文件。
- 控制面：beanshell CLI 读 ~/.beecodeai/local-control.json，打 :supervisor 的 LocalControlServer /api/script/run；和 screen/browser 共用端口/token。
- 命令：beanshell run <codefile> [--timeout 3m] [--json]；不支持 stdin；code 最大 1MB；timeout 默认 3m、上限 1h；超时先 Thread.interrupt，3 秒后杀 :script 重启。
- 方案 B：DexMaker 2.28.6 运行时生成抽象类子类（ScanCallback/BluetoothGattCallback 等）；回调只入队，脚本用 callbacks.create(Class, tag) + callbacks.poll(ms) 取事件，避免跨线程调 Interpreter。create 生成前校验无参构造（失败不留类）。
- callbacks 是线程桥：callbacks.handler(tag) 返回 Java InvocationHandler（只入队），create 是它的无参便利入口；异步回调必须用宿主 handler，不要在脚本里写匿名 InvocationHandler（bsh 无并发保证，回调线程执行脚本会丢状态）。
- 直接生成：脚本可以 import com.android.dx.stock.ProxyBuilder，用 handler(tag) 加构造参数（constructorArgTypes/Values）、onlyMethods、callSuper；接口仍用匿名实现，生成的 Parcelable 不能跨进程。
- 无障碍：`:script` 绑 `:supervisor` 的 `AccessibilityBridgeService`；AIDL 直接暴露 `AccessibilityNodeInfo`/`AccessibilityWindowInfo`/`performAction`/`dispatchGesture`/`takeScreenshot` 等原语。`GestureDescription`/`Path` 不是 Parcelable，宿主 `AccessibilityFacade` 用 `Path.approximate(0.5f)` 把每条 stroke 采成点，连同 `start`/`duration`/`willContinue`/`displayId` 放进 Bundle，服务端重建；曲线变折线，最大误差 0.5px，每条 stroke 只取一个 contour。脚本侧仍构造原生 `GestureDescription`。
- Activity 结果：宿主 `ActivityBridge.startForResult` 创建 `ResultReceiver` 放进 Intent，`PermissionActivity`/`ClipboardActivity` 先 `send(STARTED)` 再 `send(RESULT)`；脚本同步拿 `Bundle`，没有轮询文件。
- 权限：`check`/特殊设置跳转直接用 Android API；运行时权限用一次性 `PermissionActivity`，通过宿主 `activity.startForResult(Intent, timeoutMs)` 的 `ResultReceiver` 回调拿 `Bundle`，不写结果文件。无障碍通过 AIDL 暴露；通知读取/屏幕录制不在本功能内。
- 不补 ClassValue；Android 10-13 直接不支持。

代码：ScriptService.java、ScriptExecutor.java、ScriptRuntime.java、ScriptCallbackBridge.java、ActivityBridge.java、AccessibilityBridgeService.java、AccessibilityFacade.java；命令 deploy/android-runtime/beanshell/beanshell.mjs；技能 deploy/android-runtime/skills/android-script/SKILL.md。
