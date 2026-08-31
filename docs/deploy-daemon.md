# Daemon 部署手册

Daemon 使用对应平台独立制品部署。构建使用现有 `bun deploy/build-daemon.mjs [--target <target>]` 或全量构建入口；各制品可有不同 Build ID。

所有平台使用同一 CLI 操作语义：

```text
beecodeai daemon install
beecodeai daemon start|stop|restart|status
beecodeai daemon logs [-n N] [-f]
```

CLI 会按平台选择 systemd、LaunchAgent 或 Windows Scheduled Task backend；服务名和日志位置由平台实现决定，不要在手册中复制另一套控制命令。

安装时只提供 Server URL、Computer ID 等受保护配置，不把凭证写入命令、日志或制品。更新后执行 restart，等待注册完成，再通过 Server 的 `computer/status` 检查在线状态和当前 Build ID；不要手填会随重启变化的 instanceId，也不要直调内部 Daemon health 作为常规验收命令。

Windows 保留 GUI 安装和 `/S` 静默安装。远程自动化调用仓库内 `daemon/desktop/src-tauri/windows/deploy-wrapper.ps1`，由它转发到现有 `release-acceptance-controller.ps1` 并以 exit code/evidence 判定结果。

macOS 安装会在本机对跨平台 Mach-O 执行 ad-hoc 签名校验/修复；`invalid signature` 后出现 `replacing existing signature` 且最终 `valid on disk` 属于预期输出，不代表 Developer ID 公证。

## V 代号切代

V 代号是部署隔离代，不等同于 package.json semver 或 Android versionCode/versionName。切代时先在零改动 origin/main 创建并推送基线 tag，再同步 daemon DEPLOY_ENV、顺延生产端口、数据目录/DB/systemd 派生命名、Web APP_ENV 与 Gradle appEnv；旧代生产端口/env 的安全拒绝清单必须 additive 保留，历史提案和原始 fixture 不得盲目替换。验证包含默认契约测试、全量 daemon/webapp 检查和实际 prod APK 的 package/label。
