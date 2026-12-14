# 手机服务端版 APK 的运行时资产

`deploy/android-runtime/build.mjs` 把离线资产和本仓库构建产物拼成
`webapp/android/app/src/server/assets/runtime`（被 gitignore 的产物目录），再由
`webapp/scripts/build-android.mjs --edition server` 打进 APK。

进入 Gradle 前，把整棵运行树打成 `runtime.tar.zst`（GNU tar：目录、权限位、符号链接都由条目自带），
外层 zstd `--ultra -22 --long=26`。归档由两帧 zstd 组成：第三方资产（基线）一帧 + 本仓库产物一帧。
基线帧按基线 tar 的内容 sha256 缓存在 `~/.cache/beecodeai/android-runtime-build/runtime-archive/`，
命中时只把已压好的帧复制过来——第三方资产不再每次重压（这一步占整次构建约 75% 的时间）。
两帧拼起来仍是一条合法 tar 流（基线段的 EoA 在打包时去掉），设备端照旧「一个资产、一次顺序读」。

App 首装流式解包，启动自愈需要修文件时从同一个归档里按路径取件；
不再有 `manifest.txt`，也没有逐文件的 `runtime/<路径>.zst`。Termux 初始化包仍独立，不参与此封包。

拼装内容：

| 目录 | 来源 |
| --- | --- |
| `usr/` | Termux aarch64 包解包 + `patchelf` 重写 RUNPATH |
| `usr/lib/bee-sysroot/` | Debian 13 arm64 的最小 glibc 运行库（合并 `/usr` 布局：`usr/lib` 下的 loader/常用 .so、`etc` 模板、两处 CA），供兼容层绑定 |
| `usr/bin/linux-run`、`usr/lib/libtermux-exec-direct-ld-preload.so` | 兼容层产物（在资产目录 `prebuilt/<标签>/`，随清单校验；源码与重建脚本在 `native/`） |
| `pi/` | Pi 运行时归档（`@earendil-works/pi-coding-agent` 1.10.0，离线；拼装时去掉 source map、类型声明、docs 截图与 CHANGELOG，保留 docs 的 md 与许可证） |
| `usr/bin/pi` | 安卓内置 Pi 入口：用同目录的 `bun` 执行 `pi/` 中的 npm CLI；版本探测与 RPC 共用入口 |
| `usr/bin/ccusage` | 用量统计工具 ccusage 20.1.2（静态二进制，来自 `@ccusage/ccusage-linux-arm64`） |
| `usr/share/zoneinfo/` | IANA 时区数据（Debian `tzdata`，`all` 架构）；Android 没有区域文件，ccusage 的 `--timezone` 靠 `TZDIR` 指向这里 |
| `server/` | 本仓库 server 构建产物 + `drizzle` 迁移 |
| `web/` | 不随 runtime 打包：安装器首装时把 APK 里的 `assets/public`（WebView 用的同一份产物）复制成 `runtime/web`，Server 的静态目录仍指向它 |
| `daemon/` | 本仓库 daemon 的 JS bundle（由 `usr/bin/bun` 执行） |
| `skills/` | 内置技能（`deploy/android-runtime/skills/`），启动时复制到 `data/home/.agents/skills` |
| `usr/bin/browser` | 隐藏浏览器管理命令（`deploy/android-runtime/browser/`，Node，无依赖） |
| `usr/bin/screen` | 虚拟屏幕管理命令（`deploy/android-runtime/screen/`，Node，无依赖） |
| `usr/bin/beanshell` | BeanShell 脚本命令（`deploy/android-runtime/beanshell/`，Node，无依赖；仅 Android 14+） |
| `server-artifacts/<buildId>/metadata.json` | 本 build 的制品清单（只有 JSON，几 KB；二进制按需从 CDN 拉） |
| `runtime.tar.zst` | 运行树整包（放在 assets 根，不进 `runtime/`）：目录、权限位、符号链接随 tar 条目走；安装器与自愈都只读它 |
| `runtime/integrity.json` | 启动自愈的"必需集"策略表（要检查哪些文件/链接、size/sha256），不是安装成员表 |
| `termux-bootstrap.tar.zst` / `termux-bootstrap.version` | Termux 官方 bootstrap 的 tar.zst：目录、权限位、符号链接都在 tar 条目里，构建期已把官方的 `SYMLINKS.txt` 展开成真实软链（放在 assets 根，不进 `usr/`，由 App 首次安装或对齐时解压到用户前缀） |
| `termux-bootstrap.check.txt` | 构建期从官方 ZIP 导出的关键条目清单（命令、库、链接、证书、软件源公钥，以及没有任何文件的空目录），对齐与自检时用；可执行位不再需要清单（tar 条目自带 mode） |

制品清单必须由同一次 `build-all --with-app-server`（或 `build-app-server --artifacts`）产出；
缺清单直接失败，不会静默产出一个装不了桌面端的包。开发调试要跳过它时用
`build-app-server --without-artifacts`（包内不提供桌面安装入口）。

## 需要准备什么

本地资产目录（默认本机全局缓存 `~/.cache/beecodeai/android-runtime`，可用 `--assets-dir` 或
`BEECODEAI_ANDROID_RUNTIME_DIR` 改）：

```text
<assets-dir>/
├─ debs/                              Termux aarch64 包（含 proot、libtalloc）
├─ sysroot/                           13 个 Debian 13 arm64 包（glibc 运行库 + musl loader）
├─ pi/pi-<版本>-node_modules.tar.zst  Pi 运行时
├─ ccusage/ccusage-linux-arm64-<版本>.tgz  ccusage 静态二进制归档
├─ tzdata/tzdata_<版本>_all.deb      IANA 时区数据
├─ vision/det.onnx rec.onnx           PP-OCR 模型
├─ meilisearch/<版本>/                libmeilisearch.so + build-info.json
├─ libbun/<版本>/<buildId>/           libbun.so.zst + bun + libbunhost.so + MANIFEST.json
├─ prebuilt/<构建标签>/               linux-run + libtermux-exec-direct-ld-preload.so
└─ bootstrap/bootstrap-aarch64-<版本>.zip             Termux 官方 bootstrap（构建只做校验和清单来源）
   bootstrap/bootstrap-aarch64-<版本>-<sha12>.tar.zst 官方 ZIP 转成的 tar.zst（进 APK：软链与权限位随条目走）
```

`packages.lock.json` 是唯一的资产清单（真源）：一个条目 = 一个文件 = 云盘上的相对路径 = 本地资产目录里的
同一个相对路径，只记 `path` / `size` / `sha256`。构建时按它逐个校验，缺件、大小不符、sha256 不符都会
直接失败；云盘可以比清单多（旧版本、旧标签、回滚素材），清单要求的一个都不能少。

版本不写进清单，各自只有一个真源：Meilisearch 在 `deploy/meilisearch-android/version.txt`，libbun 在
`deploy/libbun/toolchain.lock.json`，bootstrap 在文件名（Termux 官方 release tag），ccusage 在归档名
（同时与 `engine-install-catalog.js` 断言一致），deb 的包名取文件名第一个 `_` 之前（Debian 包名字符集
不含下划线）。登记时 `update-lock` 会用同一组读取函数跑一遍，写进去读不出来就拒绝登记。

bootstrap 文件名按 Termux 官方 release tag 派生（`bootstrap-aarch64-<版本>.zip`），进 APK 的 zst 再带
内容 sha 前 12 位（`...-<sha12>.tar.zst`）：云盘 `bootstrap/` 是全体分支共用的一份，固定名会被别的
分支的升级覆盖；同一官方版本重打包时内容会变，靠 sha 区分，不往版本号上叠自造序号。旧版本文件留在云盘，升级不覆盖。

`prebuilt/` 是兼容层产物：一次构建一个目录（
`prebuilt/termux-exec-<版本>-<termux-exec 提交>-termux-core-<版本>-<termux-core 提交>-<日期>[-序号]/`），
目录里保持运行时名——两个上游提交直接写在目录名上，配对的两件产物也各带一行同样的出处（见「兼容层维护」）。
清单里恒为这 2 条、只指向一个标签；重建就替换这 2 条，旧标签留在云盘但不在清单里。

Gitea CLI `tea` 不内置（45252）：与桌面端一致，在「配置 Gitea 身份」时由 daemon 从
`dl.gitea.com` 下载官方 `linux-arm64` 制品到 `~/.local/bin/tea`。官方是关闭 CGO 的静态 Go
程序、不是 PIE，由兼容层交给 proot + 最小运行库执行。首次配置需要网络；完全离线时按桌面端的
做法手工安装。

daemon 侧起 `tea`（以及任何外部程序）**必须经 `linux-run` 入口**（45778）：45630 之后 daemon
跑在 App 进程里（libbun 内嵌），进程自身不加载预载库，它发起的 exec 是裸系统调用、不会按程序
类型分发——静态 Go 能跑起来但读不到 `/etc/resolv.conf`，`tea login add` 会退到本机 53 端口。
45252 当年「daemon `execFile` 校验、登录和 `tea repos list` 都能跑通」是接入器还是独立子进程
（带预载库）时的结论，不能当永久前提。

> 文件名必须与清单里的 `path` 最后一段一致（例如 `termux-licenses_2.2_all.deb`，
> 不是 `termux-licenses.deb`）。移动云盘不收 ASCII 冒号，deb 文件名里的 epoch 冒号写成
> 下划线（`openssl_1:3.6.5_aarch64.deb` → `openssl_1_3.6.5_aarch64.deb`）；`update-lock`
> 会自动改名。版本号不还原成冒号形式：没有使用方，包名只需要第一个 `_` 之前那段。

## 手机上的能力边界（44613）

- 内置 Termux bootstrap：用户和 AI 可以自己用 `pkg`/`apt` 装任意 Termux 包，装包不审批；
  动态包原生执行，`apt/dpkg` 与静态程序走 proot（约 90 ms/进程）。见下面「用户 Termux 环境」。
- 核心运行时仍不预置编译链；用户环境里 `pkg install clang` 之后可以编译（原生执行）。
  `pip install` 的纯 Python 包在核心 Python 下仍可用，C 扩展需要在用户环境里装编译链。
- 项目依赖装进虚拟环境：`python3 -m venv --without-pip .venv`，再用 `python3 -m pip --python .venv install …`
  （随包 Python 的 ensurepip 只有代码、没有离线 wheel，裸 `python3 -m venv` 建出来的 venv 里没有 `pip`）。
- `dig` 由安装器包一层默认 DNS（`@223.5.5.5`）；`nslookup` / `host` 没有包装，
  不带 `@server` 时不可用。
- npm registry 走 `registry.npmmirror.com`、pip index 走 `mirrors.aliyun.com`；
  引擎安装走 npmmirror，Goose 例外走腾讯云 npm（npmmirror 的平台二进制包落后）；
  postinstall 从 CDN 拉二进制的包（playwright、sharp 等）不受镜像影响。
- 首跑只提供 Pi；引擎页可另装 Claude Code / Codex / CodeBuddy（44754）：npm 装到 `~/.local`，安装期由运行时里的
  `usr/lib/bee-node-linux-shim.cjs` 把 Node 伪装成 linux/arm64/glibc，装完入口就是引擎自己的真实
  ELF，运行期不再需要任何中间层。Pi 仍不提供单独安装（它预装在 `$PREFIX/bin`）。
- CodeBuddy 走同一条安装路径，带 shim 会顺带装进 `@lydell/node-pty-linux-arm64`（98 KB，bionic 加载不了，
  报 `dlopen: libutil.so.1 not found`；引擎自己 try/catch 回退到普通子进程）和
  `@tencent-ai/sandbox-cli-linux-arm64`（33 MB，这条路径用不上），安装约 337 MB。因此它的远程 PTY /
  job worker 能力在 Android 上不可用——与 Linux 桌面一致（那边也默认禁用 PTY），不是 Android 独有缺陷；
  普通对话、Bash 工具、`run_in_background` 都正常。看到上面那句 dlopen 报错属于预期，不是兼容层坏了。
  不做按引擎的安装分支：体积是安装期下载、不进 APK。

## 兼容层：程序分四类，跑法四种

先说清三个词，后面就好懂了。

1. **Android 不是 Linux**：手机上没有 Linux 的 `/usr`、`/lib`；`/etc` 也不是 Linux 那套（有的设备是指向 `/system/etc` 的只读软链，有的只是一些系统文件）。App 只能写自己的沙箱目录。
2. **Termux 的程序以为自己住在 Termux 里**：它们编译时把"家"写死成 `/data/data/com.termux/files/usr`，改不了。这个写死的路径叫**假前缀**。
3. **文件其实放在两处**：随 APK 打包的在 `<App>/runtime/usr`（**核心前缀**，每次装新构建整棵替换；可写，但写进去的东西升级会丢）；用户 `pkg` 装的在 `<App>/data/termux/rootfs/data/data/com.termux/files/usr`（**用户前缀**，持久）。

再认识两个词：

- **Termux 根（rootfs）**：`<App>/data/termux/rootfs` 这一整棵树。除了 `files/usr`（用户前缀）和 `files/home`，还有 `etc`、`var/lib/dpkg`（装包记录）、`cache/apt`（下载缓存）。apt/dpkg 要看到整套系统，不是单个前缀。
- **proot**：给进程一个伪造的文件系统视图——同一个真实目录，在不同程序眼里可以出现在不同路径上。为什么必须用它：`/data/data/com.termux` 在 Android 上根本不存在，App 也没权限在 `/data/data` 下建目录（真机 `mkdir` 返回 `Permission denied`）。

### 程序分四类

| 类型 | 谁装的 | 例子 | 怎么跑 |
| --- | --- | --- | --- |
| 内置核心程序 | 我们，随 APK | node、git、bash、pi、adb | 直接跑（原生），不套 proot |
| 用户装的 Termux 包 | 用户 `pkg`/`apt` | tree、curl、python、openjdk | 跑包：带假前缀 RUNPATH 的动态程序进 proot（假前缀 → 用户前缀），不带 RUNPATH 的自编译程序原生；装/卸包：进 proot，把用户 rootfs 当 `/` |
| 用户自带的 Linux 程序 | 用户上传/下载 | Debian 版工具、Go 静态二进制 | 进 proot，借一套最小 glibc 运行库，补 DNS |
| Android 系统程序 | 系统 | `/system/bin/*` | 原样执行 |

### 每类程序的"家"和持久性

| 类型 | 读哪里 | 写哪里 | 持久吗 |
| --- | --- | --- | --- |
| 内置核心程序 | 核心前缀（`<App>/runtime/usr`，随 APK 整棵替换）；`etc` 走 `$PREFIX/etc` | 核心前缀、`HOME`、`TMPDIR` | **不持久**：核心前缀每次新构建整棵替换，装进去的东西会丢 |
| 用户装的 Termux 包 | 用户前缀 + 假前缀根 | 用户前缀、`HOME` | 持久（用户前缀；Termux 根跑法可见整套 rootfs） |
| 用户自带的 Linux 程序 | 自己的目录、`HOME` | `HOME` | 持久 |
| Android 系统程序 | 系统 | 系统 | — |

**内置核心程序不需要持久的 rootfs。** 它们直接跑在 Android 上，**需要我们提供或映射**的路径只有自己的前缀（核心前缀）和 `HOME`/`TMPDIR`（App 数据目录，持久）；程序另外还会读 `/system`、`/proc`、`/dev`、`/apex` 这些 Android 自带的目录，不需要我们映射。

核心前缀**不是只读**的（`> $PREFIX/etc/probe` 能成功，落在 `<App>/runtime/usr/etc`）；核心程序读的 `etc` 也是 `$PREFIX/etc`（`bash.bashrc`、`profile`、`tls` 等），不是 Android 的 `/etc`。`resolv.conf` 是给 proot 里的程序读的；核心 bionic 程序走 netd，不靠它做 DNS。

**用户装的 Termux 包：文件天然持久，跑法看程序形态。**

- 普通动态程序（带假前缀 RUNPATH，例如 `curl`、`bash`）走**用户前缀跑法**：不换根，root 仍是宿主 `/`，只把用户前缀绑到假前缀，再借 Debian sysroot 的 `/etc`、`/usr`、`/lib`；
- `apt`/`dpkg`、用户前缀里的静态 ELF 才需要把**整套 rootfs** 当 `/`（**Termux 根**，`-r rootfs`）。

一句话判据：**看程序形式和加载路径，不看它读写哪几个目录**——内置核心程序、纯脚本、RUNPATH 不写死假前缀的动态程序 → 原生；RUNPATH 写死假前缀的 bionic 程序 → 用户前缀跑法；要把整套 Termux rootfs 当 `/` 的 `apt`/`dpkg` 与用户前缀里的静态 ELF → Termux 根；用户自带的 glibc/musl/静态 Linux 程序 → 外部程序跑法。

修复后，原生面和两种不换根跑法看到的假前缀根（`/data/data/com.termux`）都是持久 rootfs（Termux 根本来就是 `-r rootfs`）。`cache/apt`、`files/home`、`var/lib/dpkg` 不再随会话消失。

### 一个例子：`pkg install tree`

1. **核心 bash 里直接敲**：`pkg` 是脚本，由用户前缀的 bash 直接跑（原生，没进 proot）；它调 `apt` 时，apt 属于"装包操作" → 进整套 Termux 根（`-r`）→ 看到持久 rootfs 的 `cache/apt` → 真实安装成功。`pkg` 自己的缓存判断在原生面：修复前读不到假前缀根，所以每次先跑一轮 `apt update`；修复后三条判定都不命中，20 分钟内不再 update。
2. **登录 shell（`bash -lc`，应用终端那种）里敲**：外层 `bash` 自己就是用户装的包（RUNPATH 写死假前缀）→ 整个 shell 进 proot（不换根）；里面的 `pkg`、`apt` 跟着这个 proot 走，不再分发。修复前，这个 proot 的 `/data/data/com.termux` 是临时 glue（实测 `<App>/data/tmp/proot-<pid>-XXXX`，里面只有 `files`），没有 `cache` → 真实安装报 `E: Archives directory /data/data/com.termux/cache/apt/archives/partial is missing`；修复后 `cache` 持久，装成功且不再 update。

### 四种跑法（机制参考）

| 跑法 | 一句话 | 谁走这里 |
| --- | --- | --- |
| 原生（直接跑） | 不套 proot，只把假前缀翻译成真实路径 | 内置核心程序、脚本 |
| 用户前缀（proot 不换根） | 不换根，假前缀 → 用户前缀 | 用户装的 Termux 包（RUNPATH 写死假前缀的动态程序） |
| 外部程序（proot + 最小运行库） | 不换根，额外借一套 Debian 的 `/usr /lib /etc`，补 DNS | 用户自带的 glibc/musl/静态 Linux 程序 |
| Termux 根（proot `-r`） | 把用户 rootfs 当 `/` | `apt`/`dpkg`、用户前缀里的静态 ELF |

为什么脚本和动态程序不一样：预载库只负责"把一条 exec 分发到某种跑法"；脚本本身只是被解释器执行（原生），它 exec 出来的每个程序各自判定。要不要进 proot 看它怎么装载、需不需要整套 Termux rootfs 当 `/`、需不需要假前缀里的库，不看它读写哪几个目录。进了 proot 之后不再分发——这也是"换个 shell 结果不一样"的原因。

### 怎么判断（排障先看这三条）

1. **目标进程是谁**：查当前 shell 用 `readlink /proc/$$/exe`，查别的进程把 `$$` 换成它的 PID。直接写 `readlink /proc/self/exe` 查到的是 `readlink` 自己（`/system/bin/toybox`），会看错对象。
2. **在不在 proot 里**：`grep TracerPid /proc/$$/status`——非 0 只说明这个进程被某个进程跟踪，不一定是 proot（调试器也会让它非 0）；再看 `/proc/<TracerPid>/cmdline` 是不是 proot。`mountinfo` 里没有 `TracerPid`，只用来查挂载。
3. **看到的是哪套路径**：`grep com.termux /proc/$$/mountinfo` 看 `/data/data/com.termux` 绑到哪。`BEE_EXEC_DEBUG=1` 的预载日志只在分发那一步打，进了 proot 之后就没有——没有日志不能单独当作已进 proot 的证据。

### 各跑法必须守住的契约（换写法不能丢）

- **预载库双向切换环境**：用户进程跑核心 ELF 时切回核心 `PREFIX`/`LD_LIBRARY_PATH`，并补 `GIT_SSH`/`OPENSSL_CONF`/`SSL_CERT_FILE`/`CURL_CA_BUNDLE`/`GIT_SSL_CAINFO`；核心进程跑用户程序时反过来切到用户前缀。`GIT_EXEC_PATH` 不在这里补：核心 `bin/git` 是安装期生成的包装脚本，自己按核心前缀给（见下一条），补在这里会变成第二个来源。
- **shebang 三条**：用户前缀脚本第一次执行时改头行（临时文件 + rename，长度可变）；核心脚本的头行在安装时已按实际路径改写过（`RuntimeInstaller.rewriteTermuxShebangs`），运行期不再动，每次直接 exec 解释器；`#!/usr/bin/env ...` 交给目标前缀的 `bin/env`，`-S` 拆词与 `VAR=...` 由 env 自己处理。
- **`PATH` 顺序**：用户前缀 `bin` 在核心 `bin` 之前（核心里有 `pkg` 没有 `apt`，反了会先命中核心脚本再失败）。
- **核心前缀不承载用户包**：它随每次新构建整棵替换，装进去的东西会丢；要装工具用 `pkg`（装到用户前缀）。
- **DNS**：`RuntimeDns` 是 `resolv.conf` 的唯一写者，写三处（核心 `usr/etc`、用户前缀 `etc`、rootfs `etc`）；没有默认网络是正常状态。
- **`/tmp`**：三种 proot 跑法共用一个 `guest-tmp`（跨任务可见、不自动清理）。
- **`HOME`**：绑到宿主 `data/home`，安装脚本写的配置原生侧直接可见。
  guest 环境里的 `HOME` 也用真实路径（`<App>/data/home`），不是假 home：`$HOME` 会进入工具产出的持久文件
  （`install.sh` 的 `ln -sf "$INSTALL_ROOT/$CLI"`、pip/npm 配置、postinst 写的绝对路径）。记成
  `/data/data/com.termux/files/home` 的话，这些文件出了 proot 就解析不到——软链执行表现为 `ENOENT`（127）；
  设备上装了 Termux（`/data/data/com.termux` 属于别的应用）时是 `EACCES`（126，报 `Permission denied`）。
  假 home 的 bind 保留，程序里写死假 home 的场景照常。

### 术语表

| 词 | 含义 |
| --- | --- |
| 假前缀 | `/data/data/com.termux/files/usr`，Termux 包编译期写死的路径 |
| guest | proot 里那个文件系统视图：程序在 proot 内看到的 `/`、`/etc`、`/data/data` 等 |
| 假前缀根 | `/data/data/com.termux`，guest 视角的根；`cache`、`files/home`、`var/lib/dpkg` 都挂在它下面 |
| Termux 根（rootfs） | `<App>/data/termux/rootfs`，Termux bootstrap 解包出来的宿主目录；跑法里的 `-r rootfs` 指它 |
| 核心前缀 | `<App>/runtime/usr`，随 APK 整棵替换；可写，但写进去的东西升级会丢 |
| 用户前缀 | `<rootfs>/data/data/com.termux/files/usr`，用户 `pkg` 装包的地方 |
| 预载库 | `libtermux-exec-direct-ld-preload.so`，负责路径翻译和"把命令分发到哪种跑法" |
| 分发 | 预载库决定一条命令走哪种跑法；进了 proot 之后不再分发 |
| glue | proot 为了让绑定路径存在，现场造的临时占位目录（`<App>/data/tmp/proot-<pid>-XXXX`），退出即删 |

## 用户 Termux 环境（pkg/apt）

APK 内置 Termux 官方 bootstrap（版本由 `packages.lock.json` 里那条官方 ZIP 的文件名表达，33 MB 压缩、
约 91 MB 解包）。App 第一次启动服务时解包一次到 `data/termux/rootfs`，之后的包都装进
`data/termux/rootfs/data/data/com.termux/files/usr`；核心运行时 `data/runtime/usr` 随 APK 整棵替换，用户包不要装进去。

- **装包**：`pkg install <包>` / `apt install <包>`，不需要审批；`apt/dpkg` 在 proot 里跑，
  包脚本、dpkg 数据库都按 Termux 根（`/data/data/com.termux/files/usr`）工作。
- **动态包原生执行**：预载库（`usr/lib/libtermux-exec-direct-ld-preload.so`）把编译期写死的
  `/data/data/com.termux/files/usr` 按「当前进程可执行文件所在的前缀」映射到真实路径；库路径由
  exec 入口按目标前缀切换（核心程序用自己的 `$ORIGIN` RUNPATH，用户程序用用户 `lib`，不混在一个变量里）。
  脚本 shebang 用脚本自己所在前缀的解释器，两条路径都保留可选参数（`-u`、`-S ...`）：
  - 用户前缀脚本第一次被执行时把假前缀头行改成真实解释器（临时文件 + rename，文件长度可以变），之后任何入口直接执行；
  - 核心脚本的头行在安装时已按实际路径改写过（`RuntimeInstaller.rewriteTermuxShebangs`），运行期不再改文件，每次由 exec 入口直接用核心解释器执行；
  - `#!/usr/bin/env ...` 由 exec 入口执行目标前缀的 `bin/env`，`-S` 拆词、`VAR=...` 赋值交给 env 自己处理。
- **用户前缀跑法的环境**：从调用方复制环境（不再从零拼白名单），只覆盖 `PREFIX`/`TERMUX__PREFIX`/`HOME`/`TMPDIR`/`PROOT_*`，并剔除 `LD_PRELOAD`/`LD_LIBRARY_PATH`；`PATH` 原样继承（这条跑法不切根，宿主路径在 proot 里仍可达），App 注入的证书/时区/镜像因此也可见；git 的 `GIT_EXEC_PATH`/`GIT_TEMPLATE_DIR` 由核心 `bin/git` 包装自己给，不依赖调用方继承。
- **环境双向切换**：用户进程执行核心 ELF（用户 shell 里的核心 `node`/`git`）时，exec 入口切回核心
  `PREFIX`/`TERMUX__PREFIX`/`LD_LIBRARY_PATH`，并补回核心的 `GIT_SSH`/`OPENSSL_CONF`/
  `SSL_CERT_FILE`/`CURL_CA_BUNDLE`/`GIT_SSL_CAINFO`；核心进程执行用户程序时反过来切到用户前缀。
- **分流**（程序四类与四种跑法的完整说明见上一节「兼容层」）：用户前缀下的普通动态程序原生；`apt`/`apt-get`/`dpkg`/`dpkg-deb` 和用户前缀里的静态 ELF 走 `-r` 的 Termux 根跑法（约 90 ms/次）；RUNPATH 写死假前缀的 bionic 程序（如按需装的 openjdk）走不 `-r` 的用户前缀跑法（假前缀绑到用户前缀，宿主工程目录/真实 cacerts 都可见）；glibc/musl 动态程序走外部程序跑法拿 sysroot 的 loader；用户前缀跑法同样绑 sysroot，所以里面的核心 bash 再起 java/rustc 也能跑。
  核心运行时自己的 `node`/`drill` 读的写死路径由同一条重定向映射回核心前缀。
- **镜像**：首次解包后把 `sources.list` 固定到 bootstrap 自带镜像条目里的 `MAIN`（当前 `mirrors.aliyun.com`；
  各镜像路径格式不同，不手拼），并注入 `TERMUX_PKG_NO_MIRROR_SELECT=1`，pkg 不会重新测速改选到不可达镜像。
  已有用户环境（含用户自己改过的源）不动；镜像不可达时 pkg 明确失败。
- **PREFIX**：Agent 的 shell 由引擎进程派生，引擎进程的 `PREFIX` 就是 Agent 命令里的 `$PREFIX`。
  Worker 是核心目标，exec 时兼容层按目标把 `PREFIX` 改回核心，所以 Worker 构造**引擎进程 env** 时换成用户前缀
  （`withAgentShellPrefix`，`engineEnv` 只交给 `definition.load`）；Worker 自身的 `process.env` 仍是核心前缀——
  引擎发现（`external-product` 查 `$PREFIX/bin`）依赖它。外部引擎的 proot 原样透传 env，Agent 写 `$PREFIX` 落到
  用户前缀；核心引擎（如 Pi）与核心程序在 exec 入口仍被改回核心。登录 shell 的 rc 阶段仍是核心前缀
  （`/etc/profile` 用 `$PREFIX` source profile.d，不能换），`TERMUX__PREFIX` 始终按目标前缀给。
- **全局安装落点**：`npm install -g` 与 `pip install` 默认都装到 `$HOME/.local`（`bin` 已在 PATH 最前，
  包在 `lib/node_modules`、`lib/python3.X/site-packages`），随 App 数据目录持久，升级不丢。
  npm 由登录环境注入的 `npm_config_globalconfig=<core>/etc/npmrc` 指定：`PREFIX` 切成用户前缀的 shell
  也读核心 npmrc 的 `prefix=`；用户自己的 `~/.npmrc` 优先级更高，仍可覆盖。
  pip 靠「核心 `site-packages` 不可写 → 它自己改装用户目录」，会打一行 `Defaulting to user installation…`。
  核心前缀里被封的**只有这两个装包目录**：`etc`/`var`/`bin` 仍可写（App 每次启动要写配置与运行时状态、
  启动自愈还要在 `usr/bin` 里同目录临时文件 + rename）。所以显式把包装进核心其它目录（例如 `--target $PREFIX/bin/x`）
  仍会成功，但升级时随整棵替换丢掉——这属于显式自选，不要宣称"核心前缀整体防写"。
- **启动自愈**：`runtime/integrity.json` 登记「启动必需集」（bun/meilisearch + 必需库含 soname 链接 +
  server/daemon 资产、`server/drizzle` 迁移 + PGlite 的 `db/` 资产）。服务启动时按校验戳（stat 不变就跳过哈希）校验，文件/链接坏了从同一个 `runtime.tar.zst`
  里按路径取件恢复（只在损坏时扫一遍归档，正常启动不打开它）；恢复失败显式报错、不带着坏文件启动。
  其余运行时包不逐次校验，坏了走 APK 升级或人工修复。
- **PATH**：用户前缀 `bin` 在核心 `bin` 之前——核心里有 `pkg` 脚本但没有 `apt`，顺序反了会先命中核心脚本再失败；
  用户装了同名工具就盖住核心同名命令。Worker 与核心程序侧的 `PREFIX` 仍指向核心（引擎发现、termux-exec 和核心脚本依赖），
  Agent shell 里的 `$PREFIX` 是用户前缀；`HOME`/`TMPDIR` 仍是 `data/home`、`data/tmp`。
  兼容层不改写这条 PATH：外部程序跑法与用户前缀跑法原样继承（外部程序跑法只在最前补 sysroot 的 `/usr/bin`），`-r` 的
  Termux 根用 guest 路径 `/data/data/com.termux/files/usr/bin:/system/bin`：宿主路径只有绑定进 rootfs 的
  才可见；HOME 绑到 guest 的 fake home，`~/.local/bin` 等虽可达，但里面是 glibc/bionic 工具，这种跑法没有
  sysroot loader、跑不起来，所以不放进 PATH。
- **DNS**：`RuntimeDns` 是 `resolv.conf` 的唯一写者，同一份内容写三处：核心 `usr/etc/resolv.conf`（外部程序跑法绑定到 guest 的 `/etc`）、
  用户前缀 `etc/resolv.conf`（Termux 编译、写死 `$PREFIX` 路径的程序读它）、用户 rootfs `etc/resolv.conf`（Termux 根里静态 ELF 的 `/etc`）。
  任一文件缺失时下一次刷新会重写（即使 DNS 内容没变）；没有默认网络是正常状态，只保留旧文件并记日志。
- **首次配置**：解包后跑 Termux 的 `termux-bootstrap-second-stage.sh`（执行 bootstrap 包的 postinst，
  补 ca-certificates 之类的配置），输出追加到 `data/termux.log`；失败只记日志，不阻断服务。
- **HOME**：用户环境 `HOME` 是 `data/home`。用户前缀跑法与 Termux 根跑法把 guest `HOME` 显式设成这个真实路径（不是假 home），外部程序跑法继承调用方（本来就是真实路径）；`$HOME` 派生的持久文件（git/npm/pip 配置、软链、postinst 写的路径）原生侧直接可见。三种跑法同时把 `data/home` 绑到 guest 的 `/data/data/com.termux/files/home`，写死假 home 的程序照常。
- **检查与对齐**：每次启动只做一次检查——版本标记、约 718 个关键条目（命令/库/链接/证书/公钥/
  软件源配置）在不在且非空、54 个没有任何文件的空目录在不在、三个命令（`dpkg`/`apt-get`/`curl`）
  跑不跑得起来。每次启动的自检结果都会带时间戳追加一行到 `data/termux.log`（与首次配置输出同一份）。
  全过就不动；版本不同按全量清单对齐，自检失败按关键清单对齐（缺的空目录由对齐时
  的目录条目补建）。写回走临时文件 + rename；`etc/` 只补缺失的配置文件（证书照常更新），已有配置
  一律不动；`var/`、HOME 和用户自己装的包都不碰；全程离线，失败只记日志、下次启动重试。对齐只写
  差异、不删除文件：新基础包移除的文件/链接会留在旧环境（避免误删用户文件），所以旧环境的链接数
  可能比全新安装多一两个，属预期。自检只在"缺了会让环境不可用"的面上下判断：关键文件/链接、空目录、
  三个命令；其余文件（`share/doc`、`include`、用户改过的 `etc/` 配置、`var/` 包记录）不每次比对，
  因为 `pkg upgrade`/`pkg remove` 会合法改动它们，内容漂移由版本变化的全量对齐兜底。
- **升级/回退/卸载**：用户包在 `data/termux/rootfs`；APK 升级会对齐内置基础包，但不删用户已装包、
  不动 HOME 和配置。包记录（`var/lib/dpkg`）不归我们改：文件比记录新时，用户联网 `pkg upgrade`
  会正常对齐；回退 APK 后用户环境仍在；卸载 App 随数据目录一起删除。
- **16 KB 页**：meilisearch 已按 `0x4000` 重编；构建期会扫描 runtime 与 bootstrap 的全部 ELF，只有
  `libandroid-spawn.so`（只有 named 用）和 pi 的 `linux-x64/*.node`（arm64 不加载）在允许清单里。
  设备池没有 16 KB 真机，真机行为仍是缺口。
- **自愈范围外的核心能力**：git/node/adb/proot/loader 不在启动自愈的必需集里；它们坏了要升级/重装 APK 或人工修复。
- **已知限制**：升级前已经装在核心前缀里的全局包会随这次升级消失（重装到 `$HOME/.local` 即可）；
  `dlopen` 用写死假前缀的插件加载不了（bionic 链接器入口，预载库拦不到）；
  `/system/bin/sh` 用裸 syscall 直接 exec 且还没被重写过头行的用户脚本会报 bad interpreter（Agent shell 是 Termux bash，
  正常路径会先重写）；严格 Private DNS / VPN 与兼容层同一条限制（用系统暴露的普通 DNS）。
  用户 rootfs 里不要 `sudo`、也不要直接写 `/data/data/com.termux/...`（真实路径不存在，重定向只在 Termux 程序里生效）。
  运行中的进程不会跟随 DNS 变化：`resolv.conf` 只在启动/首次解析时被读取并缓存，换网络后需要重启进程。
  核心 `bin/git` 是安装期生成的包装（真实二进制改名成 `bin/git.bin`）：它自己按核心前缀给 `GIT_EXEC_PATH`/`GIT_TEMPLATE_DIR`，所以原生面、兼容层、登录 shell 都不依赖调用方继承这两个变量；用户 `pkg install git` 装的是另一个文件，用它自己的插件目录。`GIT_SSH` 会随环境透传进用户前缀跑法，ssh 行为未单独验证。
  三种 proot 跑法共用一个 `/tmp`（`<PROOT_TMP_DIR>/guest-tmp`），跨任务可见、不自动清理；一个任务清空 `/tmp` 会影响同时运行的其他任务。
  不进 proot 的 bionic 程序仍然写不了 Android 的系统 `/tmp`。
- **基础包以 APK 自带版本为准**：装新 APK 后，用户用 `pkg upgrade` 升过的基础包会被对齐回 APK 版本；`dpkg` 记录可能仍是更高版本，`pkg upgrade` 不会主动纠正，要 `pkg install --reinstall <包名>` 才回到一致。

## 外部 Linux 程序兼容层

Android 没有 `/etc/resolv.conf`，静态 Go 会回退到 `127.0.0.1:53` 直接失败；glibc 程序在 App 域
还会撞 seccomp（`Bad system call`）。运行时按下面的规则把「App 数据目录里的外部 Linux 程序」
交给 proot（绑定本次的 resolv.conf，glibc / musl 额外绑定最小运行库）：

| 顺序 | 线索（命中即停） | 结果 |
| --- | --- | --- |
| 1 | 内置根 `$PREFIX`、`/system` `/apex` `/vendor` `/product` | 原样 |
| 2 | 带 `.note.android.ident` 的 Android 原生制品（含放进 Linux 目录的） | 原样 |
| 3 | `PT_INTERP` = `/lib/ld-linux-aarch64.so.1` | glibc 动态：sysroot + DNS |
| 4 | `PT_INTERP` = `/lib/ld-musl-aarch64.so.1` | musl 动态：sysroot + DNS |
| 5 | `.go.buildinfo` 含 `GOOS=linux / GOARCH=arm64 / CGO_ENABLED=0` | Go 静态：只补 DNS |
| 6 | 无解释器、无 Android 标记、`.rodata` 含 `/etc/resolv.conf` | 静态 Linux：只补 DNS |
| 7 | `$HOME/.local/linux/bin` 下、无 Android 标记的 aarch64 程序 | 用户显式选择（同名时优先于内置） |
| 8 | 其它 | 原样 |


判定结果缓存在 `$PREFIX/var/bee-exec-cache`，键是 `dev/ino/size/mtime_ns/ctime_ns` + 判定版本
（取 shim 自身的大小与 mtime，APK 升级自动失效）；只缓存「是不是外来程序、要哪种映射」。

### DNS 契约（按跑法区分）

`resolv.conf` 的唯一写者是 `RuntimeProvisioner` 持有的 `RuntimeDns`：网络回调只投递刷新任务，
所有写入走同一个串行执行器（实时读状态 → 临时文件 + rename）。刷新触发有三个：网络回调（权威来源）、
服务启动（兜底）、兼容层 exec 前的 `snap`（补充确认，1 秒超时）。socket 名是
`bee-dns.<包名>.<userId>`（同一用户内稳定），由 App 写在 `$PREFIX/var/bee-dns.name`。

| 跑法 | 进入前查询 App | 绑定 `resolv.conf` | 拿不到状态/文件缺失时 |
| --- | --- | --- | --- |
| glibc / musl / 静态外部 | 是（best-effort） | guest `/etc/resolv.conf` ← 核心那份 | 文件存在就放行；缺失则跳过绑定、放行 |
| 用户前缀（用户装的 bionic 程序） | 是（best-effort） | guest `/etc/resolv.conf` ← 核心那份；`$PREFIX/etc` ← 用户前缀副本 | 放行 |
| Termux 根（apt/dpkg、静态 ELF） | 否 | guest `/etc/resolv.conf` 就是 rootfs 里那份 | 放行 |

刷新永远是 best-effort：拿不到状态只记 debug，不阻断命令；没有默认网络视为正常状态。
**残留风险**：文件可能是上一次网络的内容——若那台 DNS 仍可达，程序会解析成功但拿到不是当前网络预期的
地址（分域解析、服务迁移、VPN 未就绪时走旧公共 DNS）。窗口分两类：切网/服务刚启动是秒级；
断网、飞行模式、VPN / Private DNS 未就绪会一直保留旧文件直到网络恢复。共性的「运行中进程不跟随新 DNS」
见已知限制。

**排查提示**：判断文件是否「过期」要比 App 自己的默认网络，而不是底层 Wi-Fi——App 在 VPN 里时
（例如 Tailscale），resolv.conf 写的就是该 VPN 的 DNS，和 Wi-Fi 的 DNS 不同是正常的。
App 被 force-stop（dumpsys package <包名> | grep stopped=）时整个 UID 没有网络，
读到的只是最后一次快照；重新打开 App 清除 stopped 后网络与文件都会恢复。

### proot 的绑定（谁在什么分类下绑什么）

外部程序跑法有一个**视图前缀**：优先取用户前缀；`<user>/bin/env` 或 `<user>/bin/bash` 不可执行时回退核心前缀。下表 `<view>` 即它。

| 绑定 | glibc | musl | Go 静态 | 其它静态 | 作用 |
| --- | --- | --- | --- | --- | --- |
| `bee-sysroot/usr:/usr` | ✓ | ✓ | ✓ | ✓ | 合并 /usr：`/usr/bin`、`/usr/include`、`/usr/lib` 一次全可见 |
| `bee-sysroot/usr/lib:/lib` | ✓ | ✓ | ✓ | ✓ | loader 与 libc（静态程序也会 spawn 动态子进程） |
| `bee-sysroot/etc:/etc` | ✓ | ✓ | ✓ | ✓ | nsswitch / hosts / passwd / CA |
| `<view>/bin/env:/usr/bin/env` | ✓ | ✓ | ✓ | ✓ | `#!/usr/bin/env node` 这类脚本头；**必须排在 `bee-sysroot/usr:/usr` 之后**（后绑覆盖前绑）。外部程序跑法取视图前缀的 env，用户前缀跑法取用户前缀的 env。这份 env 是 coreutils 的软链，**要求 coreutils 的 RUNPATH 带假前缀兜底**（构建期 `patchElfRpaths` 给所有 bionic ELF 加），否则 guest 里 `$ORIGIN` 落到 sysroot 就找不到 bionic 库 |
| `<view>/bin/bash:/bin/bash` | ✓ | ✓ | ✓ | ✓ | `#!/bin/bash` 脚本头（客户端的 `/bin` 是 Android 的 `/bin -> /system/bin`，没有 bash）。外部程序跑法取视图前缀（优先用户前缀；缺失回退核心）、用户前缀跑法换成 `<userPrefix>/bin/bash`、Termux 根跑法换成 `<rootfs>/data/data/com.termux/files/usr/bin/bash`——**必须绑各自前缀那份**，绑核心 bash 会跨前缀配错库 |
| `<rootfs>/data/data/com.termux:/data/data/com.termux` | ✓ | ✓ | ✓ | ✓ | 假前缀根：cache/apt、files/home、var/lib/dpkg 落在持久 rootfs 上（本次修复前是临时 glue） |
| `<view>:/data/data/com.termux/files/usr` | ✓ | ✓ | ✓ | ✓ | Termux 假前缀：旧式 `#!/data/data/com.termux/files/usr/bin/sh`（用户前缀跑法取用户前缀；外部程序跑法取视图前缀；Termux 根是 rootfs） |
| `<BEE_TERMUX_HOME>:/data/data/com.termux/files/home` | ✓ | ✓ | ✓ | ✓ | 假 home 绑到宿主 `data/home`，安装脚本写的配置原生侧可见 |
| 本次 resolv.conf（源文件不存在则跳过） | ✓ | ✓ | ✓ | ✓ | DNS；用户前缀跑法同样绑这一份 |
| `<PROOT_TMP_DIR>/guest-tmp:/tmp` | ✓ | ✓ | ✓ | ✓ | 三种 proot 跑法共用：guest 的 `/tmp` 可写；只暴露专用子目录，proot 自己的在途文件留在父目录 |

**仅 Termux 根跑法**另外绑两条同路径别名：`<BEE_TERMUX_HOME>:<BEE_TERMUX_HOME>` 与 `<userPrefix>:<userPrefix>`。
它让 `$HOME` 派生的产物（软链、pip/npm 配置）与 rewrite 后的 shebang 在 rootfs guest 里可见；
外部程序跑法绑的是 `<BEE_TERMUX_HOME>:<假 home>`（写死假 home 的程序照常），不需要这两条。

所有绑定对所有外来程序分类生效（44754 真机实测）：静态程序本身不需要 loader，但它会
spawn 动态子进程——Codex 自带的 `rg` 是 glibc 动态的，只按静态分类绑定时缺
`/lib/ld-linux-aarch64.so.1`，bash 报 `cannot execute: required file not found`（exit 127）。
脚本类子进程同理：引擎的 Bash 工具 spawn 出来的脚本要能找到 `/usr/bin/env` 或假前缀
解释器。外部程序跑法把假前缀绑到视图前缀（优先用户前缀；用户前缀缺 env/bash 时回退核心），用户前缀跑法绑用户前缀，所以 proot 内写死假前缀的旧式脚本会跑对应前缀那份；用户前缀没有的解释器（例如只在核心的 `node`、`python3`）会 `ENOENT`，脚本头改用 `#!/usr/bin/env …`。走 PATH 绝对路径的用户工具不受影响。

`env` 缺失时构建直接失败：`usr/bin/env` 是 coreutils 的软链，构建期就物化进运行树、随 tar 一起进包；
`verifyRuntime` 按真实链接查"能解析到可执行文件"，不会带着不完整的兼容层发版。`REQUIRED_EXECUTABLES`
（`build-verify.mjs`）只放磁盘上的普通文件，不要把软链加进去。

已经在 proot 里（guest 有 `PROOT_LOADER`）就直接 exec，不再套第二层 proot；外部程序跑法与用户前缀跑法都带 sysroot 的 loader（用户前缀里可以跑 glibc 子进程），只有 Termux 根没有，glibc/musl 目标会给出明确错误而不是嵌套。

**按需的 glibc C 工具链**：Debian trixie arm64 的 `gcc`（元包，提供 `/usr/bin/gcc`）、`gcc-14`、`libc6-dev`、`binutils`、`openssl`（含依赖）解到 `<core>/lib/bee-sysroot/usr` 后，外部程序跑法的 `/usr/bin` 排在 PATH 最前（按路径段去重；bionic 可执行在 proot 里本来就跑不动，放末尾会让 gcc 按名字撞上 bionic 的 ld/as）；`command -v gcc` 是 `/usr/bin/gcc`。Debian 的 gcc 元包不提供 `cc`，装了工具链时把 `<sysroot>/usr/bin/gcc` 绑成 `/usr/bin/cc`，build script 按名字调 `cc` 也命中 glibc gcc。工具链装在核心运行时里，APK 升级重解运行时会丢，升级后要重装。

已知限制：musl 只补 loader + libc，**C++ 的 musl 程序缺 `libstdc++`/`libgcc_s`**（Alpine 版约 2.9 MB，本期不补）；x86 不能运行；严格 Private DNS 下
兼容层只能用系统暴露给应用的普通 DNS，系统加密与按域名分流对它不生效（详见内置技能）。
`#!/bin/bash` 现在四种场景都能跑（45589）：guest 与宿主的 `/bin` 都是 Android 的 `/bin -> /system/bin`，
里面没有 bash，所以靠两件事补上——

1. **proot 内**：外部程序跑法把视图前缀的 bash（优先用户前缀；缺失回退核心）、用户前缀跑法把用户前缀的 bash 绑到 guest `/bin/bash`，Termux 根跑法绑 rootfs 的 bash（见上面的绑定表）；
2. **原生面**：shim 在 `beeExecForeignExec` 里把 `#!/bin/bash` 改写成当前前缀的 bash 执行
   （`beeExecBashShebang`，只在 `!beeInLayer()` 生效；proot 里交给第 1 条的 bind，避免拿错前缀）。

两种方式都依赖 bash 自己的 RUNPATH 能解析到库：核心/用户前缀 bash 是 bionic，靠
`patchElfRpaths` 加的假前缀兜底；44754 当年「裸绑 `$PREFIX/bin/bash:/bin/bash` 报
`libandroid-support.so` 找不到」就是缺这条兜底，**不是 bash 不能绑**。
`#!/bin/sh` 仍可（guest 的 `/bin/sh` 存在）。
显式入口是 `linux-run`（例如没有 preload 的调用方），退出码 126 = 无法启动，127 = 找不到命令。
它自己判定目标类型，**脚本类目标（`#!/usr/bin/env`、`#!/bin/bash`、假前缀 shebang）与预载入口
走同一套改写**，所以调用方不需要自己判断该不该包一层，也不依赖环境里有没有 `LD_PRELOAD`。

（45778 更正 44754 补测）44754 当时「daemon/bun 的 `execFileSync` 起外来 ELF 都经过 preload
拦截」成立的前提是接入器还是独立子进程、进程本身带预载库。45630 之后接入器跑在 App 进程里，
**它自身不加载预载库**，第一层 exec 不会被拦截：静态 Go 拿不到 DNS、用户前缀的 bionic 程序
`CANNOT LINK`、`#!/usr/bin/env` 脚本 `ENOENT`。daemon 侧起外部程序统一交给 `linux-run`，
不要直接 `execFile`/`spawn` 目标。

### 假路径软链（`/data/data/com.termux/...` 开头）

proot 里建出来的软链可能把目标记成假路径（`install.sh` 的 `ln -sf "$HOME/..."`；包脚本里编译期写死的 `$PREFIX`）。
原生面解析不到，`execve`/`access`/`stat` 全都会失败，表现为 `No such file or directory`（127）或
`Permission denied`（126，设备上装了 Termux 时 `/data/data/com.termux` 属于别的应用）；改前只剩 shell 的原始报错。

预载库在 termux-exec 的 `access(X_OK)` 检查**之前**先映射一次（`beeResolveGuestSymlink`）：软链目标以假 home 或
假前缀开头、且原生解析不到时，映射成 `BEE_TERMUX_HOME` 或用户前缀里的真实路径。**收敛判据是软链自身的位置**：
落在 home 或用户前缀下才映射；其他位置只诊断、不映射（宁可失败，也不执行另一个 home 的同名文件）。

映射不了时打印一行原因，带 `errno` 与 `readlink` 目标（这条日志是排障入口，不新增失败路径）：

```text
bee-exec: 软链目标不可达：<软链> -> <目标>（errno=13: Permission denied）
```

**限制**：被原生进程「真正打开/读取」时仍然失败——`cat`/`cp`/`grep`/`realpath`/编译器/解释器，以及
GNU `tar -h`（`-h` 就是解引用；运行时自带 GNU tar 1.35）。`ls`/`ls -l`/`stat`/`readlink`/`find`/`find -L`
与不带 `-h` 的 `tar` 不失败（toybox 的 `tar -h` 也不解引用），所以从这些命令**看不出**问题。 目标写成 `/data/user/0/com.termux/...` 的软链**不映射**（proot 写出来的是 `/data/data/...` 字面写法）：判断与切片必须同源，归一后再按字面切片会拼出错误路径，所以这种写法只打一行针对性诊断。

### 兼容层维护

兼容层产物（`linux-run`、`libtermux-exec-direct-ld-preload.so`）放在本地资产目录
`prebuilt/<构建标签>/` 里，随清单校验；APK 构建不需要 NDK。升级 termux-exec 或修改
`native/bee-exec-foreign.c`、`native/bee-prefix.c` 后重新生成：

```sh
# 1) 两份上游源码：用 git clone（产物的出处是脚本从 HEAD 读出来的，tarball 里没有 .git）
git clone --depth 1 --branch v2.5.0 https://github.com/termux/termux-exec-package.git termux-exec-2.5.0
git clone --depth 1 --branch v0.4.0 https://github.com/termux/termux-core-package.git termux-core-0.4.0

# 2) 一次构建：termux-core 的静态库由脚本按上游 Makefile 的源文件与常量宏自己编；
#    产物按 <termux-exec 版本>-<两个短提交>-<日期>[-序号] 放进资产目录的 prebuilt/，
#    --update-lock 替换清单里的那 2 条（清单里恒为 2 条）
node deploy/android-runtime/native/build-termux-exec.mjs \
  --source ./termux-exec-2.5.0 \
  --termux-core-src ./termux-core-0.4.0 \
  --update-lock
```

`libtermux-core_nos_c_tre.a` 不在 termux-core 的 deb 里（deb 只有 `.so`），必须从源码编；
编译选项固定为 `-O2 -fPIC -fvisibility=default` 加上游 `TERMUX__CONSTANTS__MACRO_FLAGS` 那 13 个宏。
**换选项、或拿一个空/不全的静态库照样能编过**：空库产出的 `.so` 比正确的小约 26 KB（60 多 KB 对
90 多 KB），编、链、跑都不报错，只有到设备上加载时才 `cannot locate symbol "sFileLoggerImpl"`。
所以这一步由脚本做，不要手工编、也不要手工替换那个 `.a`。尺寸会随 `native/` 的代码变，
别拿精确字节数当判据。

产物带出处，拿到任何一个包都能倒查：

- 目录标签：`prebuilt/termux-exec-2.5.0-2cd0ba6-termux-core-0.4.0-efbbd0d-<日期>/`；
- 两件产物里各有一行（`strings <文件> | grep bee-build`）：

```text
bee-build: termux-exec 2.5.0@2cd0ba6 termux-core 0.4.0@efbbd0d ndk 27.1.12297006
```

不写本仓库提交号：产物字节不该随与之无关的提交变化，否则换个提交重建就换一套哈希。
`native/dirty` 表示构建时 `native/` 下有未提交改动（这种产物不要提交）。NDK 用 27.1.12297006（实测能把
`linux-run` 复现到与清单逐字节一致）；换 NDK 版本两件字节都会变，需要重新登记。

同一天构建出不同内容会自动取下一个序号（`-2`、`-3`），不会覆盖已有目录；两件字节完全一致时复用
已有标签。不传 `--update-lock` 就只生成产物，清单元数据留给下一步登记。

产物随 PR 走「本地 → 合并 → 上传云盘」：**合并之前不要上传**，否则云盘上会出现未验收的产物。
上传新标签后旧标签默认保留（回滚素材）；只有换实现时才按「云盘资产的提交时机」的口径清理。

补丁在 `native/termux-exec-bee.patch`（只在 `ExecIntercept.c` 的单一入口加一行调用）；
termux-exec 是 Apache-2.0，修改说明与源码一起提供。

验证登录 PATH 时，证据必须来自 daemon 发起的登录 shell（`buildLoginSeed` → `$PREFIX/bin/bash -lic`），
不能在脚本里设置或覆盖 PATH；分别执行：约定目录里的程序只敲命令名、同名内置命令仍解析到 `$PREFIX/bin`。
手工 export 的 PATH 只能证明 shim 能从目录执行，证明不了 `systemLoginPath` 生效。

## 从中国移动云盘准备（推荐）

资产在团队中国移动云盘 `/构建依赖/beecodeai/android-runtime`，按 `debs/`、`sysroot/`、
`bootstrap/`、`pi/`、`ccusage/`、`tzdata/`、`vision/`、`meilisearch/<版本>/` 逐目录存放。用 cloud139 同步到本机全局缓存：

清单里出现哪些目录，就同步哪些目录——不用手写列表，拉完再自检一遍：

```bash
node deploy/ci/check-cloud-assets.mjs --pull      # 按清单同步到默认资产目录，然后比对
# 想放到别处：--assets-dir <目录>
```

它按清单的 `path` 推出目录（`debs`、`sysroot`、`bootstrap`、`pi`、`ccusage`、`tzdata`、`vision`、
`meilisearch/<版本>/`、`libbun/<版本>/<buildId>/`、`prebuilt/<标签>/`），逐个 `cloud139 sync -r` 再比对
`size` / 服务端 `sha256`，只报"清单要求、云盘缺 / 不符"。同一台机器上的所有工作区共用这份缓存；
`cloud139` 的安装、登录与续期见团队手册。

不下载也能查：`node deploy/ci/check-cloud-assets.mjs`（夜间门禁就是这条，约 10 秒）。它只比清单，不处置云盘
上多出来的文件；合并后还没上传时它会红，那是提醒。

## 没有 cloud139 时

1. 从移动云盘网页版按上面的目录结构逐个下载到缓存，文件名必须与清单里的 `path` 一致；
2. 或按 `packages.lock.json` 里的文件名（`<包名>_<版本>_<架构>.deb`）自己从 Termux 官方源下载
   （`https://packages.termux.dev/apt/termux-main`）。上游只保留当前版本，旧版本会 404，
   下到之后必须用清单的 sha256 校验；
3. 校验不过就停下来找维护者，**不要用别的版本顶替**——版本漂移会让 APK 里的运行时
   与验证过的组合不一致。

## 打包

```bash
# 默认读全局缓存；要内嵌桌面安装入口的发布包，见 docs/release-build.md 的 --artifacts 用法
node deploy/build-app-server.mjs --deployment prod --without-artifacts
node deploy/build-app-server.mjs --deployment prod --without-artifacts --assets-dir ~/android-runtime
```

产物：`build/app-server/beecodeai-app-android-server.apk`。

`deploy/build-all.mjs` 只出标准版，不含这个包。

## 云盘资产的提交时机

云盘是**公共目录**，而且只是 PR 合并之后的一个步骤：**开发与提交 PR 不依赖它**。分支里只改
`packages.lock.json` 与代码，构建读本机缓存即可；PR 门禁不访问云盘，只有夜间的全量门禁会按清单
对照云盘。

推送顺序：PR 合并 → 再同步云盘（同名替换先 `cloud139 rm -y`，再 `cloud139 upload`）→ 用
`node deploy/ci/check-cloud-assets.mjs` 自检一遍。不要在分支阶段上传尚未验收的产物，
否则公共目录里会出现还没验收的文件。

`prebuilt/` 只有内容变了才是新标签目录（同内容复用已有标签），正常流程用不到删除：直接把 `prebuilt/<标签>/` 传上去即可。
两个分支同时改同一处，清单里会是同一路径不同 sha，合并时 git 直接冲突，解冲突时把标签 +1。

不把同步放进部署任务：部分资产（如 libbun 三件）每次构建的哈希都不同，而清单固定了 sha256，
部署时重新同步会和清单对不上。

夜间「构建依赖一致性」只做一件事：用清单对照云盘，不一致就报出来。绝大多数是漏了同步，补传即可；
具体按情况判断，不做自动同步。

云盘上多出来的旧版本、旧标签是回滚素材，默认保留，脚本不删也不自动清理。只有**实现被整体替换**
（不是版本升级，例如 bun deb 换成 libbun、独立 Meilisearch 换成内嵌 `libmeilisearch.so`）时，
旧产物确认不再需要从云盘重建后，才人工删掉；删之前在任务里写清删了什么、为什么、还能从哪里恢复
（本机缓存通常有同 sha256 副本，`cloud139 rm` 也会进云盘回收站）。

## 升级契约

运行时的数据库（PGlite）内置的 PostgreSQL 大版本是升级契约的一部分：手机上已有的 home/pglite
由旧大版本初始化，新大版本打不开它，本机服务会启动失败（数据库起不来），而用户唯一的自救手段是卸载
（手机上的任务、评论、附件随之丢失）。

所以换 PG 大版本（例如 18 → 19）不能只换二进制，必须同时提供数据迁移：用旧运行时的
`pg_dump` 导出、装好新运行时后再恢复。Android 端不做运行时版本比对，这条约束靠发版流程守。

其余包（node / bun / python / git / adb / Meilisearch）可以随意升级：它们不持有用户数据的磁盘格式。

## 升级某个包或 Meilisearch

1. 从上游下载新包放进缓存（deb 文件名里的 epoch 冒号改写成下划线，`update-lock` 也会自动改）；
2. 如果新包与云端文件同名，先删远端旧文件：
   `cloud139 rm -y /构建依赖/beecodeai/android-runtime/debs/<旧文件名>`
   （`upload -f` 不会替换，会加时间戳另存）；
3. 上传新文件：`cloud139 upload <文件> /构建依赖/beecodeai/android-runtime/debs`；
4. 更新清单：`node deploy/android-runtime/update-lock.mjs --add debs/<新文件名>`
   （一次只加这一个文件，登记并重算大小、sha256；同一个包只保留一个版本，旧条目自动替换并打印替换了谁）。
   换包名（例如 `nodejs-lts` → `nodejs`）时再带 `--remove debs/<旧文件名>`（一次只删这一条）；
5. 跑一次打包命令，校验不过会直接失败并列出全部问题。

`update-lock` 以清单为准：本地 debs 目录里多出来的 deb 不会被自动写回（缓存是每台机器一份，
可能留着已下线的包），要进清单就显式 `--add`。写盘前它会用同一组读取函数跑一遍
（bootstrap / ccusage / libbun / Meilisearch / prebuilt / vision 都要读得出来）。
这样带旧副本的缓存（每台机器一份）重建时不会把已下线的包写回来；不带 `--add` 时它只重算已登记文件的 size/sha256。

### 升级 Pi 运行时

Pi 归档的结构是 `pi/node_modules`，文件名 `pi-<版本>-node_modules.tar.zst`（版本就在文件名里）：

1. 在空目录安装指定版本（只装生产依赖、不跑安装脚本）：
   `npm install --prefix <stage>/pi --omit=dev --ignore-scripts --no-fund --no-audit --min-release-age=0 --registry=https://registry.npmmirror.com @earendil-works/pi-coding-agent@<version>`
2. 打归档（保留 `pi/` 前缀，zstd 级别 11）：
   `tar -cf - -C <stage> pi/node_modules | zstd -11 -T0 -q -o pi-<version>-node_modules.tar.zst`
3. 放进缓存 `pi/`，用 `node deploy/android-runtime/update-lock.mjs --remove pi/<旧文件> --add pi/<新文件>` 替换条目；
4. 云盘 `pi/` 目录里旧版本归档保留（回滚素材），合并后再上传新文件；
5. 跑打包命令，校验不过会直接失败。

Pi 的 Node 版本要求写在包的 `engines.node`；换版本时同时确认 `nodejs` deb 满足要求。

### 升级 ccusage

ccusage 的版本固定在两处：`daemon/src/runtime/engine-install-catalog.js`（桌面安装）与归档文件名
（手机内置）。构建时断言归档名里的版本等于安装目录的版本——版本只有这两个真源，清单不存字段。

1. 从 npmmirror 下载目标版本的 linux-arm64 包：
   `https://registry.npmmirror.com/@ccusage/ccusage-linux-arm64/-/ccusage-linux-arm64-<版本>.tgz`；
2. 改名成 `ccusage-linux-arm64-<版本>.tgz`，放到缓存 `ccusage/`，用
   `node deploy/android-runtime/update-lock.mjs --remove ccusage/<旧文件> --add ccusage/<新文件>` 替换条目；
3. 同时改 catalog 的 `ccusage.version.default`（构建时与归档名断言一致）；
4. 云盘 `ccusage/` 里旧归档保留；合并后上传新文件；
5. 跑一次打包命令和用量统计回归（pi 的 daily/session JSON 解析），校验不过会直接失败。

### 升级 tzdata

时区数据固定在清单（`tzdata/` 只有一条）与 APK 运行时 `usr/share/zoneinfo`。
App 把 `TZDIR` 指向该目录，ccusage 才能按 IANA 名称（如 `Asia/Shanghai`）分日。

1. 从 Debian 镜像取 `all` 架构的 tzdata deb（与 sysroot 同一个 trixie 源）：
   `https://deb.debian.org/debian/pool/main/t/tzdata/tzdata_<版本>_all.deb`；
2. 放到缓存 `tzdata/`，用 `node deploy/android-runtime/update-lock.mjs --remove tzdata/<旧文件> --add tzdata/<新文件>`
   替换条目；
3. 云盘 `tzdata/` 里旧文件保留；合并后上传新文件；
4. 跑一次打包命令；`verifyRuntime` 会校验 `usr/share/zoneinfo/Asia/Shanghai` 与 `UTC` 是否存在。

### 升级 Termux bootstrap

bootstrap 是 Termux 官方 release 的 `bootstrap-aarch64.zip`，版本即 release tag（如
`2026.11.29-r1+apt.android-7`），版本只存在于文件名里：官方 ZIP 按版本命名
（`bootstrap-aarch64-<版本>.zip`）；进 APK 的归档再带内容 sha 前 12 位
（`bootstrap-aarch64-<版本>-<sha12>.tar.zst`），同一官方版本重打包也能区分。

**只用 Termux 官方 release 的 `bootstrap-aarch64.zip`，不自己跑生成脚本。** 官方每周发一版，选一个
release 即可。

1. 从 Termux 官方 release 下载 `bootstrap-aarch64.zip`，核对 release 页上的 size/sha256；
2. 生成 APK 用的压缩产物并替换清单里 bootstrap 的两条（release tag 由 `--version` 传入）：
   ```bash
   node deploy/android-runtime/pack-bootstrap.mjs --zip <下载的 bootstrap-aarch64.zip> \
     --version <release tag> --update-lock
   ```
   它把官方 ZIP 按版本名放到缓存 `bootstrap/bootstrap-aarch64-<版本>.zip`，`unzip` 落盘（还原 unix mode），
   把官方 `SYMLINKS.txt` 展开成真实软链（过滤规则与运行时旧实现一致，展开条数必须等于清单行数），
   再打确定性 tar 并 `zstd -19`，最后解压回读逐条比对类型/权限/软链目标，按内容 sha 命名写
   `bootstrap/bootstrap-aarch64-<版本>-<sha12>.tar.zst`，替换清单里 `bootstrap/` 的两条；
3. 合并之后传云盘 `bootstrap/`：两个文件按清单里的名字上传，**不要**再传固定名 `bootstrap-aarch64.zip`
   （全体分支共用同一目录，固定名会让别的分支的升级覆盖这一版）。旧版本文件留在云盘，升级不覆盖
   （只有换实现时才按「云盘资产的提交时机」的口径清理）；
4. 跑一次打包命令：官方 ZIP 的必需条目（`SYMLINKS.txt`、`bin/bash`、`bin/apt`、`bin/dpkg`）、路径合法性、
   `bin/bash` 可执行位都在构建期检查；`termux-bootstrap.check.txt` 由构建从 ZIP 生成，不手写、不进仓库
   （`termux-bootstrap.exec.txt` 已取消：可执行位改为取 tar 条目的 mode）；
5. 已装环境在下次启动时按新基础包对齐（见「检查与对齐」）：用户装的包、HOME、`etc/` 配置和
   `var/` 包记录都保留；空目录缺失会在自检阶段被发现并补建。

本机缓存里的旧版本文件不再被引用，可以直接删；云盘上的旧版本文件保留，回滚才用得上。

## 构建时的校验（防复发）

- `server/drizzle` 必须存在（缺迁移目录直接失败）；
- 运行树里每条相对链接都必须能解析到目标（断链在打包前就失败，不留到真机）；
- `usr/bin/{node,bun,adb,pi,screen}` 等必需可执行必须存在且带 `+x`；
- `adb` 的动态依赖库必须在 `usr/lib` 里，或以软链存在（44540 只补了 adb 一个文件、缺 6 个依赖库，
  真机执行才失败）；
- `usr/lib/libmeilisearch.so` 必须存在且非空（搜索是共享库，由 `:search` 进程 `System.load`）；
- `usr/lib/libbun.so`、`usr/lib/libbunhost.so` 必须存在且非空（Bun 运行时与 ART 宿主，
  由 `:daemon` 进程 `System.load`）；`usr/bin/bun` 是 launcher，**小于 2 MiB**
  （Termux 的 88.8 MB bun 没被替换掉会直接失败）；
- `usr/bin/bunx` 必须是指向 `usr/bin/bun` 的软链（Bun 按 argv[0] 结尾判断 bunx）；
  `usr/bin/env` 必须能解析到可执行文件；
- 清单里的每个文件都在本地资产目录、大小与 sha256 都对（一个通用循环，见 `verifyAssets`）；
  Termux bootstrap 官方 ZIP 的必需条目
  （`bin/bash`、`bin/apt`、`bin/dpkg`）与可执行位也对（缺件或不符直接失败，避免打出首启解包就失败的包）；
  `.tar.zst` 文件名里的 sha12 必须等于它自己的 sha256 前 12 位；兼容层产物在清单里恒为 2 条、同一个标签目录；
- 打包后 `verifyPackedArchive` 比对**最终的 .zst** 与运行树：条目集合 + 文件/目录/链接数量必须一致
  （漏打、多打直接失败；解出来比，基线段的 EoA 没截干净也会在这里被拦住）；
- 最终 APK 里 `assets/runtime.tar.zst` 必须是 Stored，且 `integrity.json` 登记的文件/链接都能在归档里找到
  （`check-apk-runtime-assets`；AGP 二次压缩会让运行时 `openFd` 直接失败，只有首启才暴露）。

## 为什么归档只在构建末尾打一次

tar 条目自带权限位与链接。`usr/` 来自 deb 解包、`pi/` 来自 tar，两者都保留原始 mode；运行树在全部内容
就位（Pi 链接、Meilisearch、libbun 的 bunx）后才打成一个包，`integrity.json` 也在同一时点生成，
两者必须来自同一棵树。

**不要**手改 APK 里的 `runtime.tar.zst`，或用解包后的树重打包：条目与 `integrity.json` 会脱节，
`check-apk-runtime-assets` 与启动自愈都会对不上。

## 两段压缩与基线缓存

第三方资产（Termux prefix、sysroot、Pi、libbun、Meilisearch、模型、时区）占运行树约 96%，每次构建内容
都一样，却要跟着整条 tar 用 `--ultra -22 --long=26` 重压一遍（约 245 s）。所以归档按「会不会随本次构建变」
切成两段、各压一帧，再拼成一个 `runtime.tar.zst`：

| 段 | 内容 | 压缩 |
| --- | --- | --- |
| 基线帧 | 第三方资产 | 按基线 tar 的内容 sha256 缓存在 `~/.cache/beecodeai/android-runtime-build/runtime-archive/`，命中只复制 |
| 产物帧 | `server/`、`daemon/`、`db/`、`skills/`、`server-artifacts/`，以及本仓库脚本写进 `usr/` 的命令/jar/shim | 每次重压（约 9 s） |

分界不靠路径清单，靠出处：`build-assemble.mjs` 的 `trackThirdParty` 在「安装第三方下载资产」的步骤
前后各遍历一次运行树，步骤新增的路径归基线帧，其余全部归产物帧。所以**新增本仓库写出的文件不用登记**
——它默认进产物帧，最坏只是自己被重压一次，缓存不会因此失效；新增第三方资产时把安装步骤包进
`trackThirdParty` 即可自动归基线（忘了包也只是落进产物帧，慢一点，不影响正确性）。

代价是构建期多约 0.4 s（运行树 15,200 条，遍历一次 15–20 ms，约 22 次）。

两段都用 `--blocking-factor=1`，归档正好结束在 EoA：基线段要能整段截掉自己的 EoA 再拼产物段，
否则 `tar` 读到基线末尾的空块就结束，产物段整段静默丢掉。缓存键是内容哈希，内容变一字节就换键；
缓存不自动清理，删 `runtime-archive/` 即可（下一步构建会重压一次，与不缓存时的耗时相同）。