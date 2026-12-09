# libbun：Bun 嵌入共享库（Android arm64）

主机版把接入器（daemon）放进 ART 受管进程里跑，不再由 App 直接 spawn `usr/bin/bun`
子进程（避免 Android 12+ 幽灵进程清理）。运行时就是这个 `libbun.so`：Bun 1.4.5 编成的共享库，
导出 C ABI `bun_embed_run` / `bun_embed_request_exit` / `bun_embed_version`。

Server 与 PGlite 目前仍是原生子进程，接入留待单独任务。

## 文件

| 文件 | 作用 |
|---|---|
| `build.sh` | 唯一构建入口：固定 Bun commit、应用补丁、编 `-shared`、构建 embed crate、strip、校验 |
| `libbun-embed.patch` | 嵌入补丁（基于上游 PR #39362 移植到 1.4.5） |
| `libbun-shebang.patch` | `#!/usr/bin/env …` 在 ART 进程内不被 termux-exec 改写，在 libbun 的 spawn 处一处修掉 |
| `embed/` | Rust crate，同一次构建出两件：`bun` launcher 与 `libbunhost.so`（`:daemon` 的 JNI 宿主），共用一段 dlopen/取符号的代码 |
| `install.mjs` | 把三件产物装进 Android runtime 树并登记 `manifest.txt` |
| `manifest.mjs` | 生成云盘分发的 `MANIFEST.json`（版本、buildId、canary 口径、补丁集、每件 size + sha256） |
| `toolchain.lock.json` | Bun / LLVM / NDK / Zig / Rust 的精确版本 |
| `verify.mjs` | 产物校验：SONAME、NEEDED、16KB 对齐、导出符号、无 TEXTREL |

## 构建

```bash
BUN_TOOLCHAIN_LLVM=/path/to/LLVM-23.1.7-Linux-X64 \
ANDROID_NDK_ROOT=/path/to/android-ndk-r27c \
bash deploy/libbun/build.sh
```

产物在 `deploy/libbun/dist/`：`libbun.so`（+ `.sha256`、有 zstd 时 `.zst`）、
launcher `bun`、ART 宿主 `libbunhost.so`，以及三件的 `MANIFEST.json`。

## 分发

- 代码库只存构建脚本、补丁、embed crate、toolchain lock、校验器；**不存上百 MB 的 .so**。
- 云盘按 `/<内部云盘>/libbun/<bun 版本>/<buildId>/` 存同一组三件 `libbun.so.zst` /
  `bun` / `libbunhost.so` + 各自 `.sha256` + `MANIFEST.json`（buildId 覆盖补丁集、
  embed crate 源码、toolchain 口径与 canary 开关）；**版本目录不覆盖**。
- 当前产物：Bun 1.4.5，buildId `1a85377dfcd0`，runtime `libbun.so` 112,827,128 B
  （zstd 37,795,639 B，sha256 `d8bc34b1…`）、launcher `bun` 337,992 B、`libbunhost.so` 379,512 B。
- APK 打包按 `MANIFEST.json` 的 sha256 命中本地缓存；未命中从云盘拉取并逐件校验，校验失败直接报错，
  提示跑 `build.sh`；不加载未校验的 .so。

## 为什么是共享库而不是可执行文件

- 同一批对象只把链接从 PIE 换成 `-shared`，所以宿主的 ART 进程能 `dlopen` 它；
- Android 目标的编译选项本来就带 `-fPIC`（16KB 页要求），这是能链出 `.so` 的前提；
- 一进程一次：`bun_embed_run` 第二次返回 -1，宿主必须自己保证幂等（见
  `embed/src/lib.rs` 的状态机）。

## 已知缺陷与修法（都已进补丁）

1. **崩溃处理器抢 ART 的信号**：Bun 默认用 `sigaction` 接管 SIGSEGV/SIGBUS 等，
   会绕过 ART 的 libsigchain / crash_dump。embed 模式跳过 `bun_crash_handler::init()`，
   由宿主保留信号处置；代价是 JSC 自身崩溃改由系统 tombstone 记录。
2. **`process.on('exit')` 不执行**：`request_embedded_exit()` 先把 VM 状态推到
   `Stopping`，`dispatch_on_exit` 的 `script_allowed()` 门禁就不通过。修法是在
   `Bun__Process__exit` 的 embedded 分支**先派发** exit 监听器、置
   `skip_exit_listeners = true`，再发终止请求；宿主主动停（`bun_embed_request_exit`）
   没有这个问题。

## 版本升级

Bun 升级时：换 `libbun-embed.patch` / `libbun-shebang.patch` 的基准 commit、更新
`toolchain.lock.json`、重跑 `build.sh` + `verify.mjs`，并重新生成云盘目录。
不要改 dist 里的既有产物。
