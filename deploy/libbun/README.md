# libbun：Bun 嵌入共享库（Android arm64）

主机版把 BeeCodeAI Server 与 PGlite 放进 ART 受管进程里跑，不再 spawn 原生
PostgreSQL / bun 子进程（避免 Android 12+ 幽灵进程清理）。运行时就是这个
`libbun.so`：Bun 1.4.5 编成的共享库，导出 C ABI `bun_embed_run` /
`bun_embed_request_exit` / `bun_embed_version`。

## 文件

| 文件 | 作用 |
|---|---|
| `build.sh` | 唯一构建入口：固定 Bun commit、应用补丁、编 `-shared`、strip、校验 |
| `libbun-embed.patch` | 嵌入补丁（基于上游 PR #39362 移植到 1.4.5） |
| `toolchain.lock.json` | Bun / LLVM / NDK / Zig / Rust 的精确版本 |
| `verify.mjs` | 产物校验：SONAME、NEEDED、16KB 对齐、导出符号、无 TEXTREL |

## 构建

```bash
BUN_TOOLCHAIN_LLVM=/path/to/LLVM-23.1.7-Linux-X64 \
ANDROID_NDK_ROOT=/path/to/android-ndk-r27c \
bash deploy/libbun/build.sh
```

产物在 `deploy/libbun/dist/`：`libbun.so`、`libbun.so.sha256`，以及（有 zstd 时）
`libbun.so.zst`。

## 分发

- 代码库只存构建脚本、补丁、toolchain lock、校验器；**不存 113MiB 的 .so**。
- 云盘按 `/<内部云盘>/libbun/<bun 版本>/<buildId>/` 存 `libbun.so.zst` +
  `.sha256` + `MANIFEST.json`（buildId = 补丁 + toolchain lock 的 sha256 前 12 位）；**版本目录不覆盖**。
- 当前产物：Bun 1.4.5，buildId `32ece7755bad`，raw 113,089,296 B / zstd 37,944,636 B，
  raw sha256 `9656f199cbfdbd6fb6e582bc9f100505cdc7a1c831ac0bf99b8e596ac3fb8a72`。
- APK 打包按 `libbun.so.sha256` 命中本地缓存；未命中从云盘拉取并校验，校验失败直接报错，
  提示跑 `build.sh`；不加载未校验的 .so。

## 为什么是共享库而不是可执行文件

- 同一批对象只把链接从 PIE 换成 `-shared`，所以宿主的 ART 进程能 `dlopen` 它；
- Android 目标的编译选项本来就带 `-fPIC`（16KB 页要求），这是能链出 `.so` 的前提；
- 一进程一次：`bun_embed_run` 第二次返回 -1，宿主必须自己保证幂等（见
  `poc/prod-core/apk/jni/nativehost.c` 的状态机）。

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

Bun 升级时：换 `libbun-embed.patch` 的基准 commit、更新 `toolchain.lock.json`、
重跑 `build.sh` + `verify.mjs`，并重新生成云盘目录。不要改 dist 里的既有产物。
