---
name: go-dev
description: 在这台安卓手机上用 Go 开发和构建程序，产物可交付成 Android 或 Linux arm64 的可执行文件。要写 Go 工具、CLI、要给手机或服务器出 Go 产物时使用。
---

# 在这台手机上用 Go 开发和构建

## 为什么不用 `pkg install golang`

Termux 的 Go 是 bionic 版，**解析不了域名**：手机没有 `/etc/resolv.conf`，任何 `go mod tidy` / `go get` 都会失败：

```
go: module github.com/google/uuid: Get "https://goproxy.cn/...":
    dial tcp: lookup goproxy.cn on [::1]:53: read udp ...: connection refused
```

改用官方 **linux-arm64 静态工具链**：它是静态 Linux 程序，运行时会按静态 Linux 程序跑它，**DNS 正常**（`go mod tidy` 1.3 秒拉完真实依赖）。

## 安装（一次）

```sh
mkdir -p ~/.local/go && cd ~/.local
curl -sSL -o go.tgz https://mirrors.aliyun.com/golang/go1.27.4.linux-arm64.tar.gz
rm -rf ~/.local/go && tar xzf go.tgz && mv go ~/.local/go
export PATH=$HOME/.local/go/bin:$PATH
go version          # go1.27.4 linux/arm64
```

镜像：`mirrors.aliyun.com/golang`（实测 ~2MB/s）；官方 `go.dev` 与 `golang.google.cn` 都只是 302 跳到 Google 存储，手机直连慢。

## 模块代理

```sh
go env -w GOPROXY=https://goproxy.cn,direct GOSUMDB=off
```

`goproxy.cn` / `goproxy.io` 实测可用。写进 `go env -w` 一次即可，之后所有任务复用。

实测（官方 1.27.4 linux-arm64 + `goproxy.cn` 拉真实依赖）：`go get github.com/google/uuid@latest` 1.5 秒，`CGO_ENABLED=0 go build` 9.7 秒，产物 `statically linked`，运行输出 `go on android ok <uuid>`。

## 最小工程与构建

```sh
mkdir -p ~/hello && cd ~/hello
cat > go.mod <<'MOD'
module example.com/hello

go 1.21
MOD
cat > main.go <<'GO'
package main

import "fmt"

func main() { fmt.Println("hello from go") }
GO

CGO_ENABLED=0 go build -trimpath -o hello .   # 5–10 秒
./hello
```

**`CGO_ENABLED=0` 必须显式写**：默认会走 cgo，在这台手机上会调 Termux 的 `gcc` 并失败（`CANNOT LINK EXECUTABLE "gcc": library "libclang-cpp.so" not found`）。

## 目标平台

| 目标 | 命令 | 产物 |
|---|---|---|
| 本机（Android） | `CGO_ENABLED=0 GOOS=android GOARCH=arm64 go build -o out .` | Android ELF（pie，动态），在手机上原生跑 |
| Linux 服务器 | `CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -o out .` | `statically linked` 的 Linux arm64，拷走就能跑 |

实测：两个目标各 5–10 秒；Linux 产物 `file` 显示 `ELF 64-bit LSB executable, ARM aarch64, ..., statically linked`。

## 交付

- 产物是单文件，直接给路径/附件；Linux 产物可 `scp` 到服务器。
- 交付前自检：`file <产物>` 与 `--help` / 实际运行输出一起给，不要只给「构建成功」。

## 常见错误对照

| 报错 | 真因 | 处理 |
|---|---|---|
| `lookup xxx on [::1]:53: connection refused` | 用了 bionic Go（`pkg install golang`） | 换官方 linux-arm64 工具链 |
| `CANNOT LINK EXECUTABLE "gcc": library "libclang-cpp.so" not found` | 没关 cgo | `CGO_ENABLED=0` |
| `module ... not found` / 极慢 | 代理没配 | `go env -w GOPROXY=https://goproxy.cn,direct` |
