---
name: android-runtime
description: 安卓手机服务端版运行外部 Linux 程序时的边界说明。glibc 动态程序、Rust GNU 程序、Go 静态 Linux、以及文件里带 /etc/resolv.conf 的静态 Linux 程序，直接按名字或 ./ 运行即可；线索不足的静态 Linux 放进 $HOME/.local/linux/bin 后同样直接运行，或用 linux-run；musl 动态程序本次不支持；Android 程序保持原样；外部制品（GitHub Release 等）下载慢时也按本技能的下载做法处理。
---

# 安卓运行时：运行外部 Linux 程序

手机服务端版自带 Termux 运行时（`$PREFIX`），并在进程启动时按线索自动适配外部 Linux 程序：

- **直接运行**（在 Agent 里按名字或 `./` 即可，不需要 `linux-run`，也不需要设置 DNS 或库路径）：
  - glibc 动态链接的 aarch64 程序（含 Rust 默认 `aarch64-unknown-linux-gnu` 构建、官方 Bun 与 `bun build --compile` 产物）；
  - 用 Go 构建、目标为 Linux/arm64 且 `CGO_ENABLED=0` 的静态程序（构建元数据可识别）；
  - 文件里带 `/etc/resolv.conf` 的静态 Linux 程序（Rust musl 静态、Codex 这类）：自动补 DNS；
  - 放进 `$HOME/.local/linux/bin`、不带 Android 标记的 aarch64 程序（目录在 PATH 前部、排在内置 bin 之前，同名程序优先；线索不足时用它明确表达“按 Linux 方式运行”）。
- **不要包一层**：Termux 自带命令（`node`、`git`、`curl`、`python3` 等）和 Android 系统命令本来就正常，包 `linux-run` 只会变慢；带 Android 标记的原生程序保持原样。
- **脚本**：Agent shell 里的 `#!/system/bin/sh` 脚本会继承分流，不需要包 `linux-run`。
- **需要 `linux-run` 的情况**：
  - 调用方没有 preload（App 自检 / Java 侧、其它 App）；
  - 线索不足的静态程序（文件里没有 `/etc/resolv.conf`，也不在工具目录），但你知道它是 Linux 程序；
  - 裸 syscall 启动且父进程不在 proot（例如 Go 程序 `os/exec` 起的子程序）；
  - 需要显式控制运行方式。
- **静态程序只补 DNS**：自动分流和 `linux-run` 都不给静态程序挂 glibc 库，也不改程序本身。
- **不支持**：musl 动态链接程序（sysroot 只带 glibc 加载器，补前缀补不出 musl loader）；不要用 `linux-run` 去补未知制品的依赖。

## 装自己的工具（pkg/apt）

手机主机版内置 Termux 环境，需要什么工具自己装，不需要审批：

```sh
pkg install jq                 # 或 apt install jq
pkg install python git clang
```

- 装完直接按命令名运行。带假前缀 RUNPATH 的动态包走用户前缀跑法（不换根，一次 proot 约 90 ms）；不带 RUNPATH 的自编译程序原生，速度和系统命令相近。脚本头统一用 `#!/usr/bin/env <命令>`。
- `apt`/`dpkg` 和静态程序走 proot（每次约 90 ms）：适合安装和偶尔运行，不要用它们跑高频脚本或大量子进程的构建。
- 用户前缀是 `$BEE_TERMUX_USER_PREFIX`；Agent 命令里的 `$PREFIX` 也是用户前缀（登录 rc 阶段是核心前缀）。
  用户装的同名命令会盖住核心同名命令；核心程序（node/git/npm）仍用自己的环境和库。
- pkg 已固定国内镜像（bootstrap 自带镜像条目），npm/pip 也走国内镜像；不需要挂代理，镜像不可达就换源，不要静默重试。
- 全局安装默认落 `$HOME/.local`（`npm install -g`、`pip install` 都落这里，`bin` 已在 PATH 最前），随 App 升级保留；
  pip 打印 `Defaulting to user installation…` 属正常。`pkg install` 装用户前缀，同样持久。
- 核心前缀的两个装包目录不可写，硬装会报权限错误；显式装到核心其它目录（如 `$PREFIX/bin`）仍会成功，但升级后丢。
- 项目依赖用虚拟环境：`python3 -m venv --without-pip .venv`，再 `python3 -m pip --python .venv install …`
  （随包 Python 没有 ensurepip 的离线 wheel，裸 `python3 -m venv` 建出来的 venv 里没有 pip）。
- 启动时会自愈核心必需集（bun/postgres/meilisearch 及其库）；git/node/adb/proot 等不在自愈范围，坏了让用户升级/重装 App。
- 包装进 App 私有目录的用户前缀，核心运行时不变；升级 App 不会丢已装的包。
- 不支持 `sudo`；命令里统一用 `$HOME`，不要写死 `/data/data/com.termux/...`：那是兼容层进程里的假路径，靠 preload 指到 App 私有目录，非兼容层进程（Java 侧、其它 App）读不到。
- `$HOME` 和 `/data/data/com.termux/files/home` 是**同一个目录**：Agent shell 里 `$HOME` 是 `/data/user/0/<包名>/files/data/home`，和兼容层里的假 home 同一 inode；日志里两种写法混着出现是正常的，不要以为装到了两个地方。
- `dlopen` 用写死 Termux 前缀加载插件的包可能失败；用 `pkg` 装官方包一般不受影响。
- 严格 Private DNS / VPN 下仍用系统暴露的普通 DNS，和兼容层同一条限制。

## 下载外部制品（GitHub 等）

直连速度随时段和网络变化很大（实测从几十 KB/s 到几 MB/s 都有）。慢的时候按「先测速、换端点、全程续传、最后校验」做，不要对着同一条直连反复重试：

```sh
# 直连并测速；十几 KB/s 就是慢，Ctrl-C 打断，已下部分保留
curl -fL -C - -O -w '%{speed_download} B/s\n' <URL>
# 换加速端点：把原始 URL 整段接在端点后面，继续续传
curl -fL -C - -O -w '%{speed_download} B/s\n' https://gh-proxy.com/<URL>
# 只校验自己下的那个文件；文件名要和发布页一致（-O 就是用原始文件名）
curl -fsSL -o SHA256SUMS <发布页的校验文件>
grep '<文件名>' SHA256SUMS | sha256sum -c -
```

- 端点会失效、速度会变：实测 `gh-proxy.com`、`ghproxy.net` 可用，`ghfast.top`、`github.moeyy.xyz` 返回 0 字节，`gh.llkk.cc` 超时。换端点前看「非 0 字节 + 速度」，返回 206 也可能是 0 字节。
- 中断后重跑同一条命令即可，`-C -` 从断点续；不要用 `--max-time` 卡长下载，超时会留下半截文件。
- 不要用 `sha256sum -c SHA256SUMS --ignore-missing`：名字对不上或没下的行会被跳过，只要有一个文件验过就整体退 0，看起来像全验过了。用原始文件名下载，或只 `grep` 自己那一行。
- Go / Rust 工具链另有专用镜像（见 `go-dev`、`rust-dev`），这里管的是没有专用源的 GitHub 发布制品。
- 装/下大包前先 `df -h "$HOME"`；几十 MB 的静态小二进制能解决，就不要下上百 MB 的 Chromium。

## 程序分四类，跑法四种（排障用）

同一个命令换个 shell 结果可能不一样，先确定它在哪一类、哪种跑法（完整说明见运行时代码库 `deploy/android-runtime/README.md` 的「兼容层」一节）：

| 程序从哪来 | 例子 | 怎么跑 | 数据在哪 |
| --- | --- | --- | --- |
| 内置核心程序（随 APK） | node、git、bash、pi | 原生，不套 proot | 核心前缀（随新构建整棵替换）+ `HOME`/`TMPDIR` |
| 用户 `pkg` 装 | curl、tree、python、openjdk | 带假前缀 RUNPATH 的走用户前缀跑法；自编译无 RUNPATH 的原生；装/卸包走 Termux 根 | 用户前缀（持久） |
| 用户自带的 Linux 程序 | 静态 Go、glibc/musl 二进制 | 外部程序跑法（proot + 最小运行库） | 工作目录、`HOME` |
| Android 系统程序 | `/system/bin/*` | 原样 | 系统 |

排障三条：

1. `readlink /proc/$$/exe`：程序在核心前缀、用户前缀还是别处（它查的是当前 shell；查别的进程把 `$$` 换成它的 PID）。
2. `BEE_EXEC_DEBUG=1 <命令>`：预载日志里的 `user-class=`、`exec proot(user-prefix|termux-root|external)`；进了 proot 之后没有这类日志。
3. `grep TracerPid /proc/$$/status`：非 0 只说明被某个进程跟踪（调试器也会），再看 `/proc/<TracerPid>/cmdline` 是不是 proot；`/data/data/com.termux` 绑到哪用 `grep com.termux /proc/$$/mountinfo` 看，`mountinfo` 里没有 `TracerPid`。

`/data/data/com.termux`（假前缀根）在原生面映射到持久 Termux 根，`cache/apt`、`files/home`、`var/lib/dpkg` 都持久；`files/usr` 仍按进程前缀解析（核心或用户）。

用法：

```sh
linux-run ./tool --help
linux-run /path/to/tool arg1 arg2
```

退出码：程序自身退出码原样返回；`126` 表示无法启动（运行时文件缺失、程序不是 aarch64 等）；`127` 表示找不到命令。错误信息会说明原因。
DNS 状态读不到不再阻止启动（best-effort）：程序会照常运行，解析失败由程序自己报错。

限制：

- 只支持 aarch64；x86 / x86_64 不能运行。
- 只带 libc、libstdc++、openssl 等常用库，缺库会显式报 `error while loading shared libraries`，不会自动安装。
- 命令结束即返回，后台子进程不会保留；常驻服务不要用兼容层。
- Android 目标（带 `/system/bin/linker64`）的 Go 程序即使 `CGO_ENABLED=0` 也不在自动范围，按原样运行。
- 系统开启 Private DNS（加密 DNS）时，这类程序仍可运行，但用的是系统暴露给应用的普通 DNS，解析不加密；系统加密与按域名分流对它不生效。这是 `resolv.conf` 的限制，不要声称它遵守了严格模式；需要加密解析时建议改用 Android / ARM 原生版本，不要自行修改用户的系统设置。
- VPN 生效时只使用 VPN 提供的 DNS 与搜索域；系统按域名分流、加密等设置对兼容层不生效，解析结果可能与系统程序不同。
- DNS 配置由 App 统一维护：新启动的程序会先用当下状态；运行中的程序在启动或首次解析时读一次并缓存，换网络后建议重启进程，`c-ares` 的 `dns.resolve*` 与已建连接同样需要重启。
- 如果 `linux-run` 报"运行时缺少 …"，让用户升级 App，不要自己下载库。

## 读二进制里的字符串

用系统自带的 `/system/bin/strings`。历史反馈里出现过读 23 MB 的 Go 二进制报 `Permission denied`、而 `python3 open().read()` 正常；Android 15 上按 `$HOME`、假前缀路径、软链、`linux-run` 四种上下文实测都正常，**未复现**。**推断（未验证）**：`python3` 能读到内容说明文件本身可读，问题更可能在 `strings` 这个工具或它的读取方式上；具体原因未查明。再遇到先分清是文件读不了还是工具读不了：

- 文件能读（`head -c 1 <文件>` 成功）→ 换 `python3` 提可打印串：

  ```sh
  python3 - "$文件" <<'PY'
  import re, sys
  data = open(sys.argv[1], 'rb').read()
  print('\n'.join(m.group().decode() for m in re.finditer(rb'[ -~]{6,}', data)))
  PY
  ```

- 文件也读不了（`head -c 1` 报 `Permission denied`）→ 是位置或权限问题：先用 `ls -l` / `id` 看清它在哪、属主是谁，再把文件弄到会话工作区（重新下载到 `./` 最稳）后读，不要换着工具反复试。
