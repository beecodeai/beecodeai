---
name: android-runtime
description: 安卓手机服务端版运行外部 Linux 程序时的边界说明。glibc 动态程序、Rust GNU 程序、Go 静态 Linux、以及文件里带 /etc/resolv.conf 的静态 Linux 程序，直接按名字或 ./ 运行即可；线索不足的静态 Linux 放进 $HOME/.local/linux/bin 后同样直接运行，或用 linux-run；musl 动态程序可运行（只带 loader + libc，C++ 的 musl 程序缺 libstdc++/libgcc_s）；Android 程序保持原样；外部制品（GitHub Release 等）下载慢时也按本技能的下载做法处理。
---

# 安卓运行时：运行外部 Linux 程序

手机服务端版自带 Termux 环境，外部 Linux 程序多数可以直接按名字或 `./` 运行。

## 直接运行

- glibc 动态链接的 aarch64 程序（含 Rust `aarch64-unknown-linux-gnu` 构建、官方 Bun、`bun build --compile` 产物）。
- Go 构建的 Linux/arm64 静态程序（`CGO_ENABLED=0`）。
- 文件里带 `/etc/resolv.conf` 的静态 Linux 程序（Rust musl 静态、Codex 这类）。
- 线索不足的 aarch64 程序：放进 `$HOME/.local/linux/bin` 后按名字运行。

不要包一层：Termux 自带命令（`node`、`git`、`curl`、`python3`）和 Android 系统命令本来就能跑，包 `linux-run` 只会变慢；带 Android 标记的原生程序保持原样。

脚本：`#!/system/bin/sh` 的脚本直接运行，不需要 `linux-run`；自己写的脚本，脚本头统一用 `#!/usr/bin/env <命令>`。

## 需要 `linux-run`

- 调用方没有 preload（App 自检、Java 侧、其它 App）。
- 静态程序线索不足：文件里没有 `/etc/resolv.conf`，也不在工具目录。
- Go 程序 `os/exec` 起的子程序。
- 需要显式指定运行方式。

```sh
linux-run ./tool --help
linux-run /path/to/tool arg1 arg2
```

静态程序只补 DNS：不挂 glibc 库，也不改程序本身。

## 装自己的工具（pkg/apt）

手机主机版内置 Termux 环境，需要什么工具自己装，不需要审批：

```sh
pkg install jq                 # 或 apt install jq
pkg install python git clang
```

- 装完直接按命令名运行；用户装的同名命令会盖住核心同名命令。
- 全局安装落 `$HOME/.local`（`npm install -g`、`pip install`），`bin` 已在 PATH 最前，随 App 升级保留；`pkg install` 装的东西同样持久。pip 打印 `Defaulting to user installation…` 属正常。
- 不要用 `--prefix`/`--target` 把包装进随 App 升级会替换的核心目录：核心的 npm 全局目录和 Python site-packages 不可写；核心其它目录能写，但升级后随整棵替换丢掉。
- `apt`/`dpkg` 适合装包和偶尔运行，不要用它们跑高频脚本或大量子进程的构建。
- 项目依赖用虚拟环境：`python3 -m venv --without-pip .venv`，再 `python3 -m pip --python .venv install …`（随包 Python 没有 ensurepip 的离线 wheel，裸 `python3 -m venv` 建出来的 venv 里没有 pip）。
- 命令和脚本里统一用 `$HOME`，不要写死 `/data/data/com.termux/...`；日志里 `$HOME` 和 `/data/data/com.termux/files/home` 同时出现是正常的，那是同一个目录。
- 核心程序（`git`、`node`、`adb`）坏了让用户升级或重装 App；bun/meilisearch 及依赖会在启动时自愈，不用修。
- 镜像已固定国内源，npm/pip 也走国内镜像；不要挂代理，不可达就换源，不要静默重试。
- 不支持 `sudo`。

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

## 不支持

- C++ 的 musl 动态程序（缺 `libstdc++`/`libgcc_s`）；musl 动态程序本身可以跑。不要用 `linux-run` 去补未知制品的依赖。
- x86 / x86_64 程序。
- 常驻服务：命令结束即返回，后台子进程不会保留。
- 只带 libc、libstdc++、openssl 等常用库，缺库只报 `error while loading shared libraries`，不会自动安装。
- 带 `/system/bin/linker64` 的 Android 目标程序按原样运行，不走 Linux 兼容层。
- Private DNS 或 VPN 下解析走系统暴露的普通 DNS（不加密、按域名分流不生效），结果可能和系统程序不同；需要加密解析时用 Android/ARM 原生版本，不要改用户的系统设置。
- 换网络后重启进程；`c-ares` 的 `dns.resolve*` 与已建连接同样需要重启。

## 跑不起来时

- 先看它实际在哪：`readlink /proc/$$/exe`（查别的进程把 `$$` 换成 PID）。
- 退出码：程序自身退出码原样返回；`126` 表示无法启动（运行时文件缺失、程序不是 aarch64 等）；`127` 表示找不到命令。
- 报「运行时缺少 …」时让用户升级 App，不要自己下载库。
- `/system/bin/strings` 读大文件报 `Permission denied`：先把文件拷到会话工作区再读。
