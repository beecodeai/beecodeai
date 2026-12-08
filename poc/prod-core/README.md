# ProdCore：双进程生产化原型（任务 45619）

在 ART 受管进程里跑 BeeCodeAI Server 与 PGlite 的生产化原型：`:server` 一个前台服务、
`:db` 一个被 bind 的数据库进程，两个进程各跑一个 libbun VM，DB 通过 127.0.0.1 HTTP 桥访问。

## 目录

| 路径 | 内容 |
|---|---|
| `js/dbbridge.js` | `:db` 入口：PGlite + HTTP `/query` / `/ready` / `/health` / `/backup` / `/restore`；端口 0、每次启动随机 token |
| `js/pg-http.js` | 打包进 `node_modules/pg`：node-postgres API → HTTP 桥，带单连接 FIFO 租约与断线重读 |
| `js/server-main.js` | `:server` 入口：起真实 Server bundle，指向桥；补 drizzle 的 `APP/../drizzle` 路径 |
| `js/seed.mjs` | 构建期在桌面生成已迁移种子（消掉真机 initdb 峰值）；x86 生成、arm64 打开 |
| `js/accept.mjs` | 真机验收客户端：五链路、20 并发、重启读回 |
| `apk/` | 双进程主机：`:server` 前台服务 + 看护、`:db` 服务、JNI 状态机、原生资源解包 |
| `docs/` | 实测数据、验收记录 |

## 构建

```bash
# 1) 先生成种子（桌面；口令与 bootstrap code 由环境变量注入）
POC_SEED_BOOTSTRAP_CODE=<8 位> POC_SEED_PASSWORD=<测试口令> \
  bun run poc/prod-core/js/seed.mjs tmp/prod-seed tmp/prod-app
# 2) 再打 APK
ANDROID_NDK_ROOT=<ndk-r27c> BUN_LIB=deploy/libbun/dist \
APP_SRC=tmp/prod-app SEED_DIR=tmp/prod-seed \
bash poc/prod-core/apk/build.sh
```

`APP_SRC` 是 Server bundle 目录（`bin/server.js`、`node_modules/`、`drizzle/`）。

## 运行时形态

```mermaid
flowchart TD
  UI[MainActivity] -->|startForegroundService| S[ServerService :server]
  S -->|startService + bind BIND_IMPORTANT| D[DbService :db]
  D --> B[libbun VM: dbbridge.js<br/>PGlite + HTTP 127.0.0.1 token]
  B -->|"runtime/db.json: port+token"| S
  S --> V[libbun VM: server-main.js<br/>pg -> pg-http.js]
  V -->|health ready| H[0.0.0.0:9630]
  D -.进程死亡.-> S
  S -->|指数退避 1s..30s<br/>连续 5 次失败停止| D
  D -->|onUnbind（:server 死了）<br/>startForegroundService| S
```

- 只有 `:server` 一条前台通知；`:db` 由它 bind 持有，不新增通知。
- **双向看护**：`:server` 看护 `:db`；`:db` 在 `onUnbind` 时反向拉起 `:server`。后者是必需的：
  真机 logcat 显示 MIUI `AutoStartManagerService` 拒绝系统对 `:server` 的 `START_STICKY` 重启
  （`Reject RestartService`）。`:server` 主动停止会先写 `runtime/stopping`，`:db` 不与之对抗。
- `:db` 的 VM 若自己退出（数据目录坏、JS 致命错误），进程内无法再起第二个 VM，所以它直接
  `killProcess` 自己，让 `:server` 通过 `onServiceDisconnected` 重启一个干净的 `:db`。
- 主线程不做网络：`status.json` 里的 `health` 由后台线程刷新的缓存值，否则
  `NetworkOnMainThreadException` 会把健康误报成 0。
- `NativeHost` 在 JNI 侧维护 `IDLE/STARTING/RUNNING/EXITED/FAILED`；重复 start 返回 `-EEXIST`，
  避免 POC 里 `pthread_create` 返回 0 被误判成功。
- `:db` 被杀：`onServiceDisconnected` → 退避重启；新端口/token 写回 `db.json`，`pg-http` 在
  传输错误时重读并重试一次。
- `:server` 自身异常退出：`START_STICKY` 重启；连续 5 次失败停止并在 `status.json` 写明原因。
- 数据目录 `files/app/pgdata`，首次启动从 `files/app/seed/pgdata` 复制；运行时数据不随版本覆盖。

## 备份 / 还原

- 备份：`am startservice -n com.beecodeai.prodcore/.ServerService -a com.beecodeai.prodcore.BACKUP`
  → 桥 `/backup` 调 `dumpDataDir()` 写 tar 到 `files/app/backups/`。
- 还原：先 `RESTORE --es path <tar>`（写 `pgdata.restore.tar`），再让 `:db` 退出
  （测试用 `DB_CRASH`），下次启动 `loadDataDir` 加载并删除 tar。PGlite 要求目标目录不存在，
  所以启动时先把现目录移到 `pgdata.pre-restore`，成功再删、失败回滚。

## 已知边界

- 这是**验证原型**，不是生产安装包：debug 签名、`exported` 服务、明文 HTTP 仅用于 adb 驱动。
  测试种子会 claim 一个测试 owner（账号 `admin`），口令与 8 位 bootstrap code 由
  `POC_SEED_PASSWORD` / `POC_SEED_BOOTSTRAP_CODE` 在生成种子时注入，**不写进仓库**。
  生产种子不应 claim owner，由真实用户首次启动时 claim。
- 整包（`:server` + `:db`）同时被杀时，MIUI 不会系统重启任何一方；本轮只做了应用内单进程看护。
  BootReceiver 受同一自启策略限制，未实现/未验证。
- 搜索不在本原型范围；daemon 仍在 Termux。
- fsync：PGlite 的 NODEFS 没有 fsync，持久性边界是 page cache（详见任务 45619 提案）。
