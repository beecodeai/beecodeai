# Daemon 部署手册

Daemon 使用对应平台独立制品部署。构建使用现有 `bun deploy/build-daemon.mjs [--target <target>]` 或全量构建入口；各制品可有不同 Build ID。

所有平台使用同一 CLI 操作语义：

```text
beecodeai daemon install --config <beecodeai_配置码>
beecodeai daemon start|stop|restart|status
beecodeai daemon logs [-n N] [-f]
```

CLI 会按平台选择 systemd、LaunchAgent 或 Windows Scheduled Task backend；服务名和日志位置由平台实现决定，不要在手册中复制另一套控制命令。

Server 的 `computer/installConfig` 返回 `serverUrl`、`computerId` 和 `daemonInstallConfig`。安装入口统一只接收 `daemonInstallConfig`（格式为 `beecodeai_<无填充 Base64URL JSON>`），不分别传 Server URL 和 Computer ID。完整安装配置包含 24 小时有效的短期安装授权，在有效期内可重复 enrollment 并取得该 Computer 的长期 Token，因此必须按敏感凭据处理：不要写入日志、公共工单、聊天记录或长期保留的 Shell history；安装和失败重试期间只在受控位置临时保存，安装成功或决定放弃且不再重试后立即清理。`serverUrl` 和 `computerId` 本身不是秘密。安装配置过期后失效，Computer 删除后也立即失效；不要修改、拆分或重新编码。更新后等待注册完成，再通过 Server 的 `computer/status` 检查在线状态和当前 Build ID；不要手填会随重启变化的 instanceId，也不要直调内部 Daemon health 作为常规验收命令。

Linux/macOS 解压发布包后执行：

```bash
./install.sh --config 'beecodeai_<Server 生成的配置码>'
```

Windows 图形安装先运行 Setup，再在安装后的 Desktop 主界面粘贴同一个配置码。自动化安装直接执行：

```powershell
.\BeeCodeAI-Setup.exe /S --config 'beecodeai_<Server 生成的配置码>'
```

仅 `/S` 不修改已有配置；全新安装则保持未配置。仓库内 `deploy-wrapper.ps1` 和 `release-acceptance-controller.ps1` 只用于正式制品验收，不是普通部署入口。

macOS 安装会在本机对跨平台 Mach-O 执行 ad-hoc 签名校验/修复；`invalid signature` 后出现 `replacing existing signature` 且最终 `valid on disk` 属于预期输出，不代表 Developer ID 公证。

## V 代号切代

V 代号是部署隔离代，不等同于 package.json semver 或 Android versionCode/versionName。切代时先在零改动 origin/main 创建并推送基线 tag，再同步 daemon DEPLOY_ENV、顺延生产端口、数据目录/DB/systemd 派生命名、Web APP_ENV 与 Gradle appEnv；旧代生产端口/env 的安全拒绝清单必须 additive 保留，历史提案和原始 fixture 不得盲目替换。验证包含默认契约测试、全量 daemon/webapp 检查和实际 prod APK 的 package/label。
