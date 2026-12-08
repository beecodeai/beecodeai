# Meilisearch 内嵌版（Android 共享库）

手机服务端内置的 Meilisearch：`aarch64-linux-android`（bionic）**共享库**，由 App 的 `:search`
受管进程 `System.load`，整条 server（任务队列/批次、settings、swap、dump/restore、HTTP 语义）
跑在该进程内。

为什么是共享库而不是原生二进制：二进制是 App 拉起的子进程，Android 12+ 的幽灵进程清理会把它
SIGKILL 掉，杀掉后没人拉起（根因见任务 45590）。`:search` 是声明进程，由 AMS 管理，不计入幽灵
进程；引擎崩溃也只死这一个进程，不波及 Server/DB。

`embed/` 是 JNI 包装 crate（`cdylib`）：启动 tokio + actix，调用上游公开的
`setup_meilisearch()` / `create_app()`，**不改上游源码**。

## 为什么自建

官方 `linux-aarch64` 包 334.6 MiB，其中约 269 MiB 是日文 UniDic / 韩文 ko-dic 分词词典——
默认 feature `all-tokenizations` 把它们打进 `.rodata`。我们的内容只有中文，裁掉后约 46 MiB。

**不改上游源码**：只用官方支持的 `--no-default-features --features chinese` 和标准 cargo 参数。
构建侧只有两处处理：NDK 没有 libgcc 时的链接垫片（`android-link.sh`），以及把 `embed/`
复制到解包源码旁、**复用上游 `Cargo.lock`**（不复用会依赖漂移，milli 直接编不过）。

## 固定的东西

| 项 | 值 | 改哪里 |
| --- | --- | --- |
| 上游版本 | `version.txt`（唯一来源） | 改 `version.txt` |
| NDK 大版本 | 27 | 改 `build.mjs` 的 `NDK_MAJOR`（要先在手机上验证） |
| Rust 工具链 | 跟随源码的 `rust-toolchain.toml`（当前 1.98.1） | 不用改，脚本自动装 target |
| Android API level | 24 | 改 `build.mjs` 的 `API_LEVEL` |

NDK 大版本不匹配时脚本直接失败：开发机装了 NDK 29 却静默用另一套工具链，产出会和 CI
不一样，而且往往到链接或运行时才暴露。

## 用法

```bash
node deploy/meilisearch-android/build.mjs            # 产物到 deploy/meilisearch-android/build/<version>/
node deploy/meilisearch-android/build.mjs --force    # 忽略签名强制重编
node deploy/meilisearch-android/build.mjs --output /path/to/dir
```

产物：

```
deploy/meilisearch-android/build/<version>/
  libmeilisearch.so   # strip 过的共享库（整条 server + JNI 入口）
  build-info.json     # signature + 体积、gzip 估算、sha256、构建时间
```

打包时用 `install.mjs` 把产物装进 runtime assets 的 `usr/lib/libmeilisearch.so`（manifest 记
`executable=0`，它不是可执行文件）；本脚本不直接写 assets。产物目录随云盘同步，打包侧直接复用，
不需要每次打包重编。

**sha256 只标识单次构建的产物，不能跨构建比对**：同参数全量重建的字节可能不同（实测差约
37KB，集中在地址表区域，段大小不变）；同一份 target 下没有重编时字节一致。打包侧核对的是
同一次构建写出的 `build-info.json` 里的 sha，不要拿 CI 的 sha 和本地 sha 对。

源码与 cargo target 缓存在 `tmp/meilisearch-android/<version>/`（都是 gitignore 的目录），
换参数重编只重跑受影响的 crate。

### 产物复用签名

只有签名一致才复用旧产物。签名存在 `build-info.json` 的 `signature` 字段里，包含：
`version.txt`、**源码 tarball 的 sha256**、**NDK 的 Pkg.Revision**、Rust channel、target、
API level、features。比较时只比 `signature`，不把体积、sha256、构建时间算进去——否则每次
都会重编。

只按版本号判断是不行的——换了 NDK 27.x 补丁版本、或上游同名 tag 的 tarball 变了，都会
静默复用旧产物，这是这个脚本最容易骗人的地方。

## 护栏

1. **体积预算**：strip 后超过 70MB 直接失败。上游哪天把日韩词典加回默认构建，要在构建时
   报错，而不是等 APK 大了才发现。
2. **静态自检**：`llvm-readelf` 校验 AArch64、DYN、interpreter（共享库没有 PT_INTERP，空才对；
   可执行文件必须是 `/system/bin/linker64`）、NEEDED 只有 `libdl/libm/libc`、LOAD 段 0x4000
   对齐；产物里必须有 `version.txt` 的版本串；sha256 写进 `build-info.json` 供打包侧核对。
3. **失败说人话**：`-lgcc` 报错会提示「NDK 版本或链接参数变了」；下载失败会说明在拉什么；
   校验不通过会打印实际值并删掉半成品。

## 构建通过 ≠ 能跑

构建机是 x86_64，编完**不能**在本机加载 aarch64 共享库，所以脚本的校验只能是静态的；
真机验证见任务 45621 的验收（装包后 `ps` 看到 `:search`、`/health` 200、搜索可用）。

反例（真实踩过）：Meilisearch **v1.53.1** 在 Android 上编译、链接、strip 全部通过，一上
真机就段错误：

```
__libc_init → SystemProperties::Init → snprintf → 静态链接的 mimalloc（override malloc）→ SIGSEGV
```

原因是 1.53.1 用 `mimalloc` 当全局分配器（带 `override`，全局替换 malloc），在 bionic 的
libc 初始化阶段就被调到；v1.56.0 换成了 `tikv-jemallocator` +
`override_allocator_on_supported_platforms`，Android 不在支持列表 → 回退系统分配器，直接用
libc 的 malloc。

所以**真机验证不能省**：手机服务端包的验收清单里必须有「装包后在手机上跑起来并搜一次」；
控制面文案这类界面改动由专门的验证任务承接，不能只靠代码审查。

## 版本策略

**绑定固定上游版本（见 `version.txt`），不主动跟版本**，也不做版本探测或自动升级：`version.txt`
是唯一真源，脚本只按它构建。

只有出现安全修复、或确实需要新能力时才升级，而且升级必须在真机上验证过再合：

1. 改 `version.txt` 为新 tag，跑一次构建（上游换了 `rust-toolchain.toml` 时脚本会自动装 target）。
2. 确认体积仍在 60MB 内、`build-info.json` 的 `signature` 如预期（版本 / NDK / rust channel）。
3. 把体积和 gzip 估算同步给打包侧；sha256 随构建次变化，不作为升级信号。

## 失败怎么排

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `需要 NDK 27.x` | 构建机只有别的大版本 | 装 NDK 27，或确认新版本在手机上验证过再改 `NDK_MAJOR` |
| `unable to find library -lgcc` | NDK 或上游链接参数变了 | 检查 `android-link.sh` 与 NDK 版本；垫片目录里要有空 `libgcc.a` |
| `rustup: no such target` | 上游换了 toolchain | 脚本会自动 `rustup target add`；失败时看网络或 rustup 安装 |
| 体积超 60MB | 上游把词典加回默认构建 | 确认 `--no-default-features` 是否仍然生效；必要时看上游 feature 变更 |
| 校验 `依赖了 bionic 之外的库` | 引入了额外动态库 | 看 linker 参数，是否误链了 glibc 或 libgcc_s |
