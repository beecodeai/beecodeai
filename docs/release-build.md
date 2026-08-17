# 正式制品构建与安装

## 构建入口

全量构建入口无参数，一次生成同一个 Build ID：

```bash
node deploy/build-all.mjs
```

分别构建使用薄入口；它们与全量构建复用同一实现：

```bash
node deploy/build-server.mjs
node deploy/build-daemon.mjs
node deploy/build-daemon.mjs --target windows-x64
node deploy/build-app.mjs
```

Daemon target 可选 `linux-x64`、`linux-arm64`、`windows-x64`、`macos-x64`、`macos-arm64`。每次入口都会清空根 `dist/`，分别构建的结果不能在同一目录累积。

最终目录：

```text
dist/
  build-info.json
  server.docker
  daemon/
    manifest.json
    audit.json
    metafile/<target>.json
    linux-x64.tar.gz
    linux-arm64.tar.gz
    windows-x64.zip
    macos-x64.zip
    macos-arm64.zip
  app/
    prod.apk
    dev.apk
```

每个 Daemon 压缩包严格只有两个文件：Linux/macOS 为 `beecodeai`、`install.sh`，Windows 为 `beecodeai.exe`、`install.ps1`。SHA-256、Bun 版本、体积、metafile 和资产扫描统一在压缩包外的 manifest/audit 中。

## Daemon 安装

解压对应平台压缩包后执行。

Linux/macOS：

```bash
./install.sh install \
  --server-url 'http://server.tailnet-name.ts.net:9630' \
  --computer-id '<Server 分配的 computer_id>'
```

Linux 会通过 sudo 安装到 `/usr/local/bin/beecodeai` 并管理 systemd；macOS 以当前 GUI 用户安装到 `~/.local/bin/beecodeai`，在目标机执行本地 ad-hoc 签名后管理 LaunchAgent。压缩包不做 Developer ID 签名或公证；ad-hoc 签名只用于让交叉构建的 Mach-O 通过本机 launchd 校验。两者升级和同版重装都直接覆盖固定文件。

Windows PowerShell：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 `
  -Action Install `
  -ServerUrl 'http://server.tailnet-name.ts.net:9630' `
  -ComputerId <computer_id>
$env:BEECODEAI_ENV = "v6"
beecodeai daemon run
```

Windows 安装到 `%LOCALAPPDATA%\BeeCodeAI\bin\beecodeai.exe`，只提供前台运行；若程序正在运行导致覆盖失败，停止后重新执行安装。

卸载保留 `~/.beecodeai-v6` 或 `%USERPROFILE%\.beecodeai-v6`：

```bash
./install.sh uninstall
```

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Action Uninstall
```

## 安装后验收

安装完成后，在具备仓库构建依赖与 Runtime 登录状态的验收机上，以绝对路径运行：

```bash
npm --prefix daemon run acceptance:release -- \
  --manifest="$PWD/dist/daemon/manifest.json" \
  --target=linux-x64 \
  --installed-executable=/usr/local/bin/beecodeai \
  --acceptance-env-file=/secure/acceptance.env
```

该入口不重新构建 Daemon。它先校验压缩包只有两个文件、bundle/binary SHA、安装文件 SHA、Build ID 与 Runtime manifest，再用已安装二进制执行现有完整 production acceptance。每个声明支持的平台必须分别保留成功报告；没有真机或 required Runtime 真 API 结果的平台保持未验证。
