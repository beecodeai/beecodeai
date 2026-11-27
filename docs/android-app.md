# 安卓客户端：后台策略与网络

本文说明安卓标准版（客户端）和主机版（手机服务端）在后台行为上的差异，以及用 Tailscale 访问 Server 时的已知网络现象。

## 标准版：纯客户端，不常驻

- 标准版只连接一个外部 Server，没有本机 Server、本机 Daemon 或 `LocalRuntime`；任务与 Agent 在 Server / Daemon 上运行。
- 退到后台后，App 进程可能被 Android 冻结或回收，WebSocket 断开；这是预期行为，不是故障。
- 回到前台时，`app-lifecycle` 的 `resume` 触发 `agent-client` 的 `reconnectNow('foreground')`，立即重连；重连后会话订阅按 `lastSeq` 续传，App 数据重新拉取，断网期间的消息不会丢。
- 因此标准版没有前台服务、常驻通知和通知权限申请。附件下载由系统 `DownloadManager` 继续，不依赖 App 进程。
- 取舍：后台进程被回收后可能冷启动回首页，当前页面状态可能不保留；任务/会话数据在 Server，不会丢。

## 主机版：本机服务器，继续常驻

主机版启动本机 Server 与 Daemon，需要前台服务、通知与唤醒锁；这部分见 `ServerRuntimeService` 与「本机服务器」页的「后台运行」卡。两版差异由 edition 决定，不是用户设置。

## 主机版：数据存在哪、怎么备份

主机版的全部数据都在 App 私有目录 `/data/user/0/<包名>/files/data` 下：PostgreSQL 数据目录 `home/pgdata`、附件 `attachments`、会话与接入器 `daemon/`、服务端身份与密钥（`server-secret`、`server-id`、`bootstrap-code`、`host-mode`）。**卸载 App 或清除数据会把这些全部删掉**，系统没有卸载前提醒的钩子。

「本机」页的「数据备份」卡提供一键导出：

- 备份包含：`pg_dump` 逻辑备份、附件、会话消息（`daemon/beecodeai-dev.db` 与 `session-stores/`）、服务端密钥、`home/.ssh`。
- 不包含：运行环境、搜索索引、构建缓存、日志、任务工作区（代码 clone）和任务级凭证文件；恢复后工作区需要重新拉取。
- 文件写到手机公共下载目录 `下载/BeecodeAI/backup-<yyyyMMdd-HHmm>.enc`，用 OpenSSL 兼容的 AES-256-CBC（PBKDF2-HMAC-SHA256，200000 次）加密；密码不保存。
- 导出会先停本机服务与接入器，导出结束后恢复；正在运行的任务会被中断。
- 卸载 App 不会删除公共下载目录里的备份文件。

恢复不在产品内：App 读不到公共下载目录里的文件。需要恢复时由内部工具或测试/调试包按下面的命令处理（只证明备份内容完整，不代表正式包有用户可自助恢复的入口）：

```bash
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -md sha256 \
  -in backup-20261126-1500.enc -out backup.tar.gz
tar xzf backup.tar.gz
# 停 App 后恢复 postgres.dump 与文件，再启动 App
```

代码位置：`webapp/android/app/src/server/java/com/beecodeai/app/server/BackupJob.java`（导出与加密）、`LocalRuntimePlugin.java`（`backupExport` / `backupStatus` / `backupCancel`）、`ServerRuntimeService.java`（导出期间的前台通知与 `START_STICKY` 空 intent 分支）、`webapp/src/pages/local/data-backup.tsx`（界面）。

## Tailscale 网络

Tailscale 在 Android 上以系统 `VpnService` 运行。设备深度休眠、切换网络或 Tailscale 自身重连时，隧道可能短暂不可用。此时从后台回到 App：

- 会先看到「重连中」；
- 第一次 WebSocket 建连尝试最多 3 秒，失败后按 1/2/4/8… 秒退避重试；
- 隧道就绪后通常很快恢复（任务 44922 真机实测：隧道恢复后回前台约 1 秒重连成功）。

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

## 代码位置

- 标准版生命周期与重连：`webapp/src/services/app-lifecycle.ts`、`webapp/src/services/agent-client.ts`
- WebSocket 建连超时/退避：`webapp/src/lib/sdk/ws-transport.ts`
- 标准版原生入口（无前台服务）：`webapp/android/app/src/main/java/com/beecodeai/app/MainActivity.java`
- 主机版前台服务：`webapp/android/app/src/server/java/com/beecodeai/app/server/ServerRuntimeService.java`
