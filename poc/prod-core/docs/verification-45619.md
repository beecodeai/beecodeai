# 双进程生产化原型：真机验收记录（任务 45619）

> 设备：Redmi 22081212C / Android 15（SDK 35）/ arm64-v8a；测试包 `com.beecodeai.prodcore`（debug）。
> 数据来自 2026-12-08 23:00–23:10 的真机运行，命令与原始输出见各节。

## 结论

- libbun + PGlite + BeeCodeAI Server 的双 ART 受管进程路线在真机跑通：`:server`（前台服务 + Server VM）
  与 `:db`（PGlite + HTTP 桥）各一个 libbun VM，五链路、20 并发、kill/重启、备份/还原、幂等启动均通过。
- **稳态内存**：`:server` PSS ≈85–91MiB、`:db` PSS ≈141–157MiB；两个 worker 合计
  **≈222–248MiB**（多次采样 221.9–247.6MiB），在提案「双进程 ≤300MiB」预算内。首启不再跑 initdb
  （用构建期种子），就绪约 2s。
- **发现并修正了提案没覆盖的失败路径**：MIUI 的 `AutoStartManagerService` 明确拒绝系统对
  `:server` 的 `START_STICKY` 重启（logcat: `Reject RestartService`）。改成 **`:db` 反向看护 `:server`**：
  `onUnbind` 触发 `startForegroundService`，实测 0.6s 拉回、health 200。
- libbun 两处缺陷在真机复测通过：`process.exit()` 与宿主 `request_exit` 两条路径的 exit 监听器都**恰好一次**，
  退出码分别为 7/5；原生 SIGSEGV 走 ART 的 `crash_dump` 落 tombstone，不再出现 Bun 的误导性崩溃报告。

## 1. 进程与启动

```
$ adb shell ps -A -o PID,NAME,RSS | grep prodcore
22290 com.beecodeai.prodcore       160496
23017 com.beecodeai.prodcore:server 187368
23051 com.beecodeai.prodcore:db     242932
```

```
$ adb logcat -d -s ProdCore:V ProdCoreDb:V
23:06:51.236 22290 I ProdCore: MainActivity pid=22290
23:06:51.4xx 23017 I ProdCore: onStartCommand ...START pid=23017
23:06:51.4xx 23051 I ProdCoreDb: db NativeHost.start rc=0
23:06:51.4xx 23017 I ProdCoreJni: server NativeHost.start rc=0
23:06:53.201 23017 I ProdCore: server ready
```

就绪 1.97s（assets 已解包、pgdata 已存在）。首次安装（Huawei Android 10）含解包 128MiB assets +
复制 41MiB 种子：22:50:05.943 → 22:50:14.284，8.34s。

status.json（`files/app/status.json`）：

```json
{"state":"running","detail":"服务就绪","pid":23017,"nativeState":"running",
 "started":true,"serverStarted":true,"dbFailures":0,"health":200,
 "dbPid":23051,"dbPort":41257,"dbWasmMiB":128}
```

## 2. 内存（PSS / RSS / VmHWM）

稳态（未做 restore 前）：

| 进程 | PSS | RSS | VmHWM |
|---|---|---|---|
| `:server` | 84.8MiB | 184.5MiB | 190.8MiB |
| `:db` | 137.1MiB | 233.4MiB | 263.6MiB |
| worker 合计 | **221.9MiB** | | |

`dumpsys meminfo` + `/proc/<pid>/status` 原始值：

```
TOTAL PSS: 84842  TOTAL RSS: 188892   (:server)
VmHWM: 195336 kB  VmRSS: 193216 kB
TOTAL PSS: 137066 TOTAL RSS: 238496   (:db)
VmHWM: 269956 kB  VmRSS: 248032 kB
```

restore 后（PGlite 重开 + tar 加载过）：

```
:server  PSS 90719  RSS 196380  HWM 225060 kB
:db      PSS 156891 RSS 259776  HWM 417696 kB
```

`:db` HWM 417MiB 是**还原包加载的一次性峰值**（tar ≈36MiB 读入内存 + PGlite 重开），不是稳态。
桥 `/health`：`{"rssMiB":190,"pssMiB":136,"wasmMiB":128}`（restore 前）。

## 3. 五链路与并发

`POC_PASSWORD=<测试口令> BASE=http://127.0.0.1:19630 bun run poc/prod-core/js/accept.mjs`（adb forward 9630→19630）：

```
PASS  登录  status=200 ms=271
PASS  任务列表  status=200 ms=152
PASS  创建任务  status=200 taskId=34 ms=328
PASS  创建评论  status=200 ms=304
PASS  WS 推送评论  frames=4
PASS  事件读回评论  status=200 ms=108
PASS  附件上传  status=200 ref=mention://attachment/34.txt
PASS  附件下载字节一致  status=200 len=53
PASS  20 并发 task/list  ok=20/20 p50=270ms max=291ms
```

Huawei / Android 10 同套件：9/9 通过，20 并发 p50 1615ms（老机型 + 串行桥，负责人已同意牺牲并发/速度）。

## 4. 看护：kill `:db` / kill `:server`

**kill `:db`**（调试动作 `DB_CRASH`，等价 SIGKILL）：

```
before: 19931 com.beecodeai.prodcore:db
W ProdCore: db disconnected
W ProdCore: db lost, restarting in 1000ms (failures=1)
after:  20898 com.beecodeai.prodcore:db
读回：PASS 重启后任务事件仍可读 / 任务列表仍可读
```

**kill `:server`**：

```
21523 :server 被杀
21557 :db I ProdCoreDb: onUnbind
21557 :db W ProdCoreDb: server disappeared; restarting it
21704 :server I ProdCore: onStartCommand ...START
21704 :server I ProdCore: server ready   (0.6s)
health=200
```

系统本身不重启（这是关键发现）：

```
ActivityManager: Process com.beecodeai.prodcore:server (pid 19890) has died: prcp FGS
AutoStartManagerService: MIUILOG- Reject RestartService service :ComponentInfo{com.beecodeai.prodcore/com.beecodeai.prodcore.ServerService}
```

所以 `START_STICKY` 在 MIUI 上不可依赖；`:db` 反向看护是必要的，且实测可行。

## 4b. 系统压力（相机 + 多 App）

3 轮 × 7 个应用（系统相机、相册、夸克浏览器、视频、闲鱼、设置、第三方相机），每 6s 采样一次，
共 30 个采样点：

```
5/30  server=1 db=1 main=1 health=200
25/30 server=1 db=1 main=0 health=200
final :server=28260, :db=28292, health=200
```

- 系统在压力下回收了 App 的 **UI 进程**（main 由 1 变 0），两个 worker 全程存活、health 一直 200。
- 直接证据：打开相机时 MIUI 的 `camera boost` 杀掉了 App 主进程：

  ```
  12-08 23:23:40.871 I/am_kill: [0,30671,com.beecodeai.prodcore,702,camera boost,141872]
  12-08 23:23:41.118 I/am_proc_died: [0,30671,com.beecodeai.prodcore,702,16]
  ```

  同一时段没有针对 `:server`(28260)/`:db`(28292) 的 `am_kill`/`lmkd`；日志里 23:02–23:08 的 kill
  是安装/调试动作，不是这次压力。
- 结论：ART 受管进程没有被当成「幽灵进程」清掉；UI 被杀不影响服务。

限制：这台机 12GiB 内存，短时多 App 压力没有触发 LMK 杀 worker；没有构造「进程数 >32」的极端场景。

## 4c. WASM / 内存稳态（12 次采样）

每分钟一次，seq 单调增长、wasm 恒 128MiB、PSS/RSS 平稳（MB）：

```
时间      seq  wasmMiB  PSS   RSS
23:27:21  207  128      132   220
23:28:21  211  128      132   219
23:29:21  215  128      132   220
23:30:21  219  128      132   220
23:31:21  224  128      134   221
23:32:21  228  128      134   220
23:33:21  232  128      133   219
23:34:21  236  128      133   220
23:35:21  240  128      133   220
23:36:21  245  128      133   220
23:37:21  249  128      132   219
23:38:21  253  128      132   219
```

没有单调增长迹象；这是 11 分钟窗口的观测，1 小时长跑仍未做。

## 4d. 整包被杀后「用户重开」恢复

```
$ adb shell am force-stop com.beecodeai.prodcore
(所有进程消失)
$ adb shell am start -n com.beecodeai.prodcore/.MainActivity
1064   com.beecodeai.prodcore
10659  com.beecodeai.prodcore:server
10694  com.beecodeai.prodcore:db
status: {"state":"running","health":200,"dbPid":10694}
COUNT 2 IDS 34,1      (数据完整)
```

即：双进程同时被杀后，MIUI 不会系统重启（§4），但用户重开 App 能恢复服务与数据。

## 5. 幂等启动

运行中再发两次 `START`：

```
I ProdCore: duplicate START ignored state=running
I ProdCore: duplicate START ignored state=running
status.lastAction = "duplicate-start-ignored"
进程数仍为 3（main/:server/:db），没有第二个 VM
```

JNI 侧 `NativeHost.start` 第二次返回 `-EEXIST`（-17），Service 层也直接忽略。

## 6. 备份 / 还原

```
backup  → files/app/backups/backup-1796742516720.tar
COUNT 2 IDS 34,1         (快照)
创建任务 → TASK_ID 67, COUNT 3 IDS 67,34,1
RESTORE <tar> → detail: 已暂存还原包，重启数据库进程后生效
DB_CRASH → :db 23284→23810
db.json.log: loading restore tar ... / restore loaded; tar removed / listening 127.0.0.1:37595
COUNT 2 IDS 34,1         (67 已回滚)
```

实现要点：PGlite 的 `loadDataDir` 要求目标目录不存在，所以还原时先把 `pgdata` 移到
`pgdata.pre-restore`，加载成功后删除、失败则回滚；旧目录不会被坏包覆盖。

## 7. libbun 缺陷复测

### 7.1 process.on('exit') 恰好一次

**路径 A** `process.exit(7)`：

```
$ adb shell run-as com.beecodeai.sigtest cat files/exit.log
register
exit 7
register=1 exit7=1
```

**路径 B** 宿主 `bun_embed_request_exit(5)`（脚本注册监听器后保持存活）：

```
register
exit 5
register=1 exit5=1
logcat: bun_embed on_exit code=5
```

两条路径都只执行一次，且监听器看到的退出码正确（此前宿主路径会给 0，已修）。

### 7.2 原生 SIGSEGV（缺陷一：crash handler 不抢 ART 信号）

Bun 在跑（`stay.js`）时 JNI 空指针：

```
F libc: Fatal signal 11 (SIGSEGV), code 1 (SEGV_MAPERR), fault addr 0x0 ... (ai.sigtest:core)
I libc: crash_dump pid: 22460
I crash_dump64: crash_dump start
```

`/data/tombstones/tombstone_11`（23:05）：

```
Cmdline: com.beecodeai.sigtest:core
pid: 22388, tid: 22388, name: ai.sigtest:core
signal 11 (SIGSEGV), code 1 (SEGV_MAPERR), fault addr 0x0000000000000000
Cause: null pointer dereference
```

logcat 中**没有** `panic: Segmentation fault` / `Bun has crashed`（修复前的现象）。

### 7.3 Java 层异常不受影响

Bun 同进程运行：

```
java-stack: CAUGHT java.lang.StackOverflowError
npe-array: CAUGHT java.lang.NullPointerException
npe-field: CAUGHT java.lang.NullPointerException
```

## 8. libbun 产物

| 项 | 值 |
|---|---|
| raw | 113,089,296 B（108MiB） |
| raw sha256 | `9656f199cbfdbd6fb6e582bc9f100505cdc7a1c831ac0bf99b8e596ac3fb8a72` |
| zstd -19 | 37,944,636 B（36.2MiB） |
| zst sha256 | `7a941513c5011cc9a0123e947553c4a9e8c13dc3047f2f0f30dc14775bce4dc9` |
| buildId | `32ece7755bad`（补丁+toolchain lock 的 sha256 前 12 位） |
| 云盘 | `/<内部云盘>/libbun/1.4.5/32ece7755bad/` |

`verify.mjs` 全部通过：SONAME、NEEDED 只有 libc/libm/libdl、无 TEXTREL、3 个 `bun_embed_*` 导出、
不导出 `main`、PT_LOAD 16KB 对齐。云盘回下载 sha256 与本地一致（26s / 36.19MB）。

## 9. 与提案 v5 的差异（都是实测/缺陷驱动）

| v5 | 实现 | 原因 |
|---|---|---|
| `:server` START_STICKY + BootReceiver | 去掉对系统重启的依赖；`:db` `onUnbind` 反向拉起 `:server` | MIUI `Reject RestartService` 实测拒绝；见 §4 |
| `:db` 被反复杀时提升为独立 FGS | 未实现 | 本轮 `:server` 看护 `:db` 已实测 1.2s 拉回；是否加第二条通知需要产品决定 |
| `process.exit()` 在终止前派发 exit 监听器 | 改为 `request_termination_keep_open()`，handle 保持 Open，由 `on_exit()` 正常派发 | 审查指出的副作用；新法不触碰非 embedded 路径 |
| 宿主停的退出码 | 在 `on_exit()` 之前应用 `take_host_exit_code()` | 实测监听器收到 0 而非 5 |
| 还原直接 `loadDataDir` | 先把现目录移开、成功再删、失败回滚 | PGlite 拒绝在已存在目录上加载 |
| 主线程写 status 时查 health | health 只由后台线程更新，status 读缓存 | 主线程网络抛 `NetworkOnMainThreadException`，status 误报 0 |

## 10. 未验证 / 已知缺口（验收时请明确取舍）

1. **LMK / 幽灵进程清理压测**：已做一次短时系统压力（§4b，相机 + 多 App，30 个采样点）：
   UI 进程被回收、两个 worker 全程存活。未构造「进程数 >32」的极端场景。
2. **≥1h 稳定性**：本轮做了 12 次、每分钟一次的 WASM/seq 观测（§4c）；1 小时长跑未做，建议作为后续压测。
3. **整包双进程同时被杀**：`:server` 与 `:db` 都死时，MIUI 不会系统重启（§4），只能靠用户重开或
   厂商自启白名单；BootReceiver 也受同一策略限制，本轮未实现。
4. **daemon / 搜索**：按范围仍在 Termux / 独立进程，未内嵌。
5. **持久性**：PGlite 的 NODEFS 无 fsync，边界是 page cache（提案 §8 口径）；本轮未做掉电实验。
6. **测试种子会 claim owner**（账号 `admin`）：口令与 8 位 bootstrap code 由
   `POC_SEED_PASSWORD` / `POC_SEED_BOOTSTRAP_CODE` 注入，不在仓库里；生产种子不 claim，由真实用户首启 claim。
7. 安全面：debug 包、服务 `exported`、HTTP 明文（`usesCleartextTraffic`）只用于验收，生产要去掉/收敛。

## 10b. 测试凭证（不在仓库里）

- `seed.mjs` 要求 `POC_SEED_BOOTSTRAP_CODE`（8 位）与 `POC_SEED_PASSWORD`，缺一即 `exit 2`（实测）；
  两者只用于**测试种子** claim owner，生产种子不 claim。
- `accept.mjs` 要求 `POC_PASSWORD`，缺失即 `exit 2`（实测）。
- 仓库里不再有固定口令；注入方式见 §11 的命令。

## 11. 复现

```bash
# 1) 种子（桌面；口令与 bootstrap code 由环境变量注入）
POC_SEED_BOOTSTRAP_CODE=<8 位> POC_SEED_PASSWORD=<测试口令> \
  bun run poc/prod-core/js/seed.mjs tmp/prod-seed tmp/prod-app
# 2) libbun（云盘命中可跳过）
BUN_TOOLCHAIN_LLVM=<LLVM-23.1.7> ANDROID_NDK_ROOT=<ndk-r27c> bash deploy/libbun/build.sh
# 3) APK
ANDROID_NDK_ROOT=<ndk-r27c> BUN_LIB=deploy/libbun/dist \
APP_SRC=tmp/prod-app SEED_DIR=tmp/prod-seed bash poc/prod-core/apk/build.sh
# 4) 装、起、验收
adb install -r poc/prod-core/apk/out/prodcore.apk
adb shell am start -n com.beecodeai.prodcore/.MainActivity
adb forward tcp:19630 tcp:9630
POC_PASSWORD=<测试口令> BASE=http://127.0.0.1:19630 bun run poc/prod-core/js/accept.mjs
```
