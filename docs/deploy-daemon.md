# Daemon 部署手册

Daemon 使用对应平台独立制品部署。构建使用现有 `bun deploy/build-daemon.mjs [--target <target>]` 或全量构建入口；各制品可有不同 Build ID。

所有平台使用同一 CLI 操作语义：

```text
beecodeai daemon install [--config <beecodeai_配置码>]
beecodeai daemon start|stop|restart|status
beecodeai daemon logs [-n N] [-f]
```

CLI 会按平台选择 systemd、system LaunchDaemon 或 Windows Scheduled Task backend；服务名和日志位置由平台实现决定，不要在手册中复制另一套控制命令。

Server 的 `computer/installConfig` 返回 `serverUrl`、`computerId` 和 `daemonInstallConfig`。安装入口统一只接收 `daemonInstallConfig`（格式为 `beecodeai_<无填充 Base64URL JSON>`），不分别传 Server URL 和 Computer ID。完整安装配置包含 24 小时有效的短期安装授权，在有效期内可重复 enrollment 并取得该 Computer 的长期 Token，因此必须按敏感凭据处理：不要写入日志、公共工单、聊天记录或长期保留的 Shell history；安装和失败重试期间只在受控位置临时保存，安装成功或决定放弃且不再重试后立即清理。`serverUrl` 和 `computerId` 本身不是秘密。安装配置过期后失效，Computer 删除后也立即失效；不要修改、拆分或重新编码。更新后等待注册完成，再通过 Server 的 `computer/status` 检查在线状态和当前 Build ID；不要手填会随重启变化的 instanceId，也不要直调内部 Daemon health 作为常规验收命令。

Linux/macOS 解压发布包后执行：

```bash
./install.sh --config 'beecodeai_<Server 生成的配置码>'
```

已有有效配置时，可以不传 `--config` 重装或升级；安装程序不重新 enrollment，不改写配置，并用新二进制重启服务：

```bash
./install.sh
```

全新机器也可先无配置安装。macOS 此时只安装 binary 与 CLI symlink，不写 system plist；必须再次通过发布包 `./install.sh --config <配置码>` 完成 enrollment、安装定义并启动，不能绕过发布安装器直接改写系统服务。Linux 保持其现有未配置安装语义。如已存在的配置文件无法读取、JSON 无效或字段内容无效，无配置安装会明确失败，不会将其当作全新安装。

Windows 图形安装先运行 Setup，再在安装后的 Desktop 主界面粘贴同一个配置码。自动化安装直接执行：

```powershell
.\BeeCodeAI-Setup.exe /S --config 'beecodeai_<Server 生成的配置码>'
```

仅 `/S` 是 Windows 的保配置重装/升级入口：已有有效配置时不改写配置并重启 Daemon；全新无配置安装后 Daemon Scheduled Task 保持禁用，Desktop 的托盘、开始菜单和手动启动配置入口仍可用。之后可在 Desktop 粘贴配置码，或用上述带 `--config` 的静默安装命令完成配置并启动。仓库内 `deploy-wrapper.ps1` 和 `release-acceptance-controller.ps1` 只用于正式制品验收，不是普通部署入口。

不支持手工覆盖单个 Daemon 二进制作为升级方式；这会绕过服务定义、Desktop 和安装器的同步更新。官方的“只升级程序、不改配置”方式是无参数重跑当前平台的完整安装包。

macOS 安装会在本机对跨平台 Mach-O 执行 ad-hoc 签名校验/修复；`invalid signature` 后出现 `replacing existing signature` 且最终 `valid on disk` 属于预期输出，不代表 Developer ID 公证。

macOS 安装必须由目标普通用户启动并授权 sudo。安装器将 binary 固定到 `/usr/local/libexec/beecodeai-v6/beecodeai`，CLI 固定为 `/usr/local/bin/beecodeai`，system definition 固定为 `/Library/LaunchDaemons/com.beecodeai.daemon.v6.plist`；LaunchDaemon 使用 `UserName`/`GroupName` 降权到安装用户，并使用该用户 HOME、shell 和日志目录。另一管理员不能静默接管既有安装。

`beecodeai daemon start|restart` 会等待 system job、本机 health 和 Server register 收敛后才成功；`stop` 会等待 job 与 health 消失，但只影响当前启动周期，不取消下次开机自启。长期停用使用 `beecodeai daemon uninstall`，它移除 system definition、固定 binary、受管 symlink 和旧 LaunchAgent 残留，保留安装用户数据。`status` 分开报告 definition、system job、health、registered 和 Build ID，不能只以 plist 或 loaded 状态判断健康。

system LaunchDaemon 能在安装用户未图形登录时启动 Daemon；它不保证登录钥匙串、GUI session、登录后 ssh-agent、网络盘或 VPN 可用。相关 Runtime 必须以实际 `runtimeInfo`、self-test 或启动错误为准，不得因 Daemon 在线而宣称可执行。

## V 代号切代

V 代号是部署隔离代，不等同于 package.json semver 或 Android versionCode/versionName。切代时先在零改动 origin/main 创建并推送基线 tag，再同步 daemon DEPLOY_ENV、顺延生产端口、数据目录/DB/systemd 派生命名、Web APP_ENV 与 Gradle appEnv；旧代生产端口/env 的安全拒绝清单必须 additive 保留，历史提案和原始 fixture 不得盲目替换。验证包含默认契约测试、全量 daemon/webapp 检查和实际 prod APK 的 package/label。
