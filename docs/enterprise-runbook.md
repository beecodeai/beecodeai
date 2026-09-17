# 企业版交付与运维 RUNBOOK（离线包 / Server / daemon 安装升级 / 回滚排障）

适用版本：BeeCodeAI 企业版，版本口径只有 Build ID（`YYYYMMDDHHMMSS-<12位git sha>`），不引入 semver / Release Notes。
组件：发布机 → 企业离线包 → 客户 Server（Docker）→ 各客户端电脑 daemon（systemd / launchd / Scheduled Task）+ root host 升级代理。

相关文档：
- 发布与制品：[release-build.md](./release-build.md)
- Server 部署细节：[enterprise-server-deploy.md](./enterprise-server-deploy.md)
- daemon 安装细节：[deploy-daemon.md](./deploy-daemon.md)

---

## 1. 发布与交付（内部）

### 1.1 构建

在仓库根目录：

    node deploy/build-all.mjs

产出 `dist/`：`build-info.json`、`server.docker`、`daemon/`（全平台制品 + `metadata.json`）、`app/`。
要求工作树对应预期 commit：Build ID 末 12 位必须等于 HEAD 的 git sha 前缀，构建脚本会强校验。

### 1.2 组装企业离线包

    node deploy/release.mjs

产出（不重复构建，消费已构建 `dist/`；只写本地目录，不做任何上传）：

    dist/enterprise/beecodeai-enterprise-<buildId>/
      deploy.sh                    Server 部署脚本
      server.docker                Server 镜像（docker image save | gzip）
      images/postgres17.docker     PostgreSQL 17.11 依赖镜像
      images/meilisearch.docker    Meilisearch v1.53.1 依赖镜像
      server-artifacts/<buildId>/  与客户 Server 托管目录同构（扁平）
        metadata.json
        install.sh / install.ps1
        beecodeai-linux-x64.tar.gz / beecodeai-linux-arm64.tar.gz
        beecodeai-macos-x64.zip / beecodeai-macos-arm64.zip
        beecodeai-windows-x64.exe
        BeeCodeAI-Setup.exe
        BeeCodeAI-prod-<buildId>.apk / BeeCodeAI-dev-<buildId>.apk
      SHA256SUMS
      RUNBOOK.md

### 1.3 校验与交付

    cd dist/enterprise/beecodeai-enterprise-<buildId>
    sha256sum -c SHA256SUMS          # 全部 OK 才可交付

把整个目录拷到 U 盘 / 预装物理机，现场解压。**没有 CDN / 对象存储 / 自定义下载 API**；断网可装。

---

## 2. Server 部署与升级

### 2.1 前提

- Linux 宿主机，Docker Engine + Compose v2，磁盘剩余 ≥ 2 GiB。
- Server 与客户端电脑、手机加入同一 Tailscale / VPN，之后全部使用该 tailnet 地址。
- 端口（默认 9630）空闲。

### 2.2 首装

    cd beecodeai-enterprise-<buildId>
    sudo ./deploy.sh install --deployment default --port 9630 --public-url http://<tailnet-ip>:9630

- 脚本自行提权（root / sudo / su），首装生成 DB 密码、Meilisearch master key 与 8 位 bootstrap code，写入 `<data-dir>/deploy.<deployment>.env`（0600），只打印 bootstrap code。
- 只 `docker load` 包内镜像，Compose 用 `pull_policy: never`，断网可装。
- 把包内 `server-artifacts/<buildId>/` 复制到 `<data-dir>/server-artifacts/`，容器只读挂载并由 Server 静态托管在 `/dl`。

验收：

    curl -sS -X POST -H 'content-type: application/json' -d '{}' http://<host>:9630/api/server/health
    curl -sS -o /dev/null -w '%{http_code} %{content_type}\n' http://<host>:9630/dl/<buildId>/metadata.json
    # 期望 200 且 content-type 非 text/html

浏览器打开 `--public-url`，用 bootstrap code 创建首位管理员。

### 2.3 升级

带新离线包到现场，解压后**无参重跑**：

    sudo ./deploy.sh

- 只重建 Server 容器，PostgreSQL / Meilisearch 与数据卷不动；Server 启动自动执行数据库 migration。
- 新 daemon build 目录追加到 `<data-dir>/server-artifacts/`，旧 build 保留（支持降级/修复与旧客户端）。
- 升级后各客户端 daemon 的「最新版本」随新 build 出现。

### 2.4 回滚 / 状态 / 卸载

    # 回滚 Server：旧镜像仍在本机，改 compose 里的 image tag 后重建
    docker compose -p beecodeai-<deployment> -f <data-dir>/compose.<deployment>.yaml up -d

    sudo ./deploy.sh status
    sudo ./deploy.sh uninstall        # 只删容器/网络，保留数据卷、制品目录、状态文件

回滚 Server 不回滚数据库 migration；需要数据回退时按备份恢复。

---

## 3. daemon 安装与升级

### 3.1 新装（必须人工执行）

webapp → 电脑列表 → 新建 → 详情页安装面板给出一行命令。Linux / macOS：

    curl -fsSL '<serverUrl>/dl/<buildId>/install.sh' -o /tmp/bcai-install.sh
    bash /tmp/bcai-install.sh --server '<serverUrl>' --build '<buildId>' --config '<配置码>'

Windows（PowerShell）：

    iwr '<serverUrl>/dl/<buildId>/install.ps1' -OutFile $env:TEMP\bcai-install.ps1
    & $env:TEMP\bcai-install.ps1 -Server '<serverUrl>' -Build '<buildId>' -Config '<配置码>'

- `--config` 是 Server `computer/installConfig` 返回的 `beecodeai_...` 配置码（24h 有效），按敏感凭据处理：不写日志、不留长期 shell history，安装成功即清理。
- 安装脚本自行提权；安装用户以 `SUDO_USER` 传给发布包安装器。
- 显式固定端口（严格防火墙/固定复现场景）：

      bash /tmp/bcai-install.sh --server '<serverUrl>' --build '<buildId>' --config '<配置码>' --port 9701

  缺省不写端口，由 OS 随机分配，实际端口写入本部署 `daemon.runtime.json`。
- 离线包内（同目录有 metadata.json 与平台包）：`bash install.sh --config '<配置码>'`。
- 同一主机可并存多个部署：加 `--deployment <代号>`。

### 3.2 升级

界面：电脑详情 → 有新版本时出现「升级」→ 可选具体版本（新→旧，≤10，支持降级/修复）。所有已登录 human 都可点，可离开页面。

机制：Server 置目标态 → root host 每 10s `POST /api/daemon/hostSync` 领取目标 → 下载校验/前检查/替换二进制/写服务定义/reload/重启/健康门禁 → 成功二次 sync 报 ok；失败自动回滚并报 failed。Server 按 metadata 中 target=`${platform}-${arch}` 显式挑选裸 daemon 制品；Windows 用 `beecodeai-windows-x64.exe` 原地替换，只有首次安装才用 `install.ps1` 按 target=`windows-x64-setup` 挑 `BeeCodeAI-Setup.exe`。macOS 分支：reload = `launchctl bootout` + `bootstrap`，重启 = `launchctl kickstart -k`；候选二进制在 `--version` 之前以安装用户身份做 ad-hoc `codesign`（arm64 未签名二进制无法执行）。

手动触发一次 host run（排障用）：

    sudo systemctl start beecodeai-host-<代号>.timer     # Linux
    sudo launchctl kickstart -k system/com.beecodeai.host.<代号>   # macOS

### 3.3 查看状态

    beecodeai daemon status      # daemon 运行态 + Host 在线 / Host 已装版本 / Host 最近错误 / 升级进行中
    beecodeai daemon logs -n 200 # 同时输出 daemon 与 host 日志
    systemctl status beecodeai-daemon-<代号> beecodeai-host-<代号>.timer

本部署文件（Linux）：

    ~/.beecodeai-<代号>/bin/beecodeai                  # daemon 二进制（owner=安装用户）
    ~/.beecodeai-<代号>/daemon-config.json              # 连接配置（0600）
    ~/.beecodeai-<代号>/daemon.runtime.json             # 运行期端口（无 secret）
    /etc/systemd/system/beecodeai-daemon-<代号>.service
    /etc/systemd/system/beecodeai-host-<代号>.service / .timer
    /usr/local/libexec/beecodeai-host-<代号>/beecodeai  # root host 副本（不随升级替换）
    /etc/beecodeai/beecodeai-host-<代号>.json           # root-owned 连接事实副本（0600）

### 3.4 macOS 本部署文件与服务管理

macOS 与 Linux 共用同一套 `daemon install` / `daemon host` / 升级引擎，差异只在服务定义与进程管理：

    ~/.beecodeai-<代号>/bin/beecodeai                       # daemon 二进制（owner=安装用户，ad-hoc 签名）
    ~/.beecodeai-<代号>/daemon-config.json                   # 连接配置（0600）
    ~/.beecodeai-<代号>/daemon.runtime.json                  # 运行期端口（无 secret）
    ~/.beecodeai-<代号>/logs/beecodeai-daemon-<代号>.out.log # daemon 日志
    ~/.beecodeai-<代号>/logs/beecodeai-host-<代号>.out.log   # host 日志（daemon logs 一并 tail）
    /Library/LaunchDaemons/com.beecodeai.daemon.<代号>.plist # daemon：RunAtLoad + KeepAlive
    /Library/LaunchDaemons/com.beecodeai.host.<代号>.plist   # host：RunAtLoad + StartInterval=10，无 KeepAlive
    /usr/local/libexec/beecodeai-host-<代号>/beecodeai       # root host 副本（不随远程升级替换）
    /etc/beecodeai/beecodeai-host-<代号>.json                # root-owned 连接事实副本（0600）

host 以 root 运行、每 10s 跑一次 `daemon host --data-root ~/.beecodeai-<代号>`；daemon 以安装用户运行。

    launchctl print system/com.beecodeai.host.<代号>                # 查看 host（RunAtLoad / StartInterval / 无 KeepAlive）
    launchctl print system/com.beecodeai.daemon.<代号>              # 查看 daemon
    sudo launchctl kickstart -k system/com.beecodeai.host.<代号>    # 手动触发一次 host run
    sudo launchctl kickstart -k system/com.beecodeai.daemon.<代号>  # 重启 daemon
    codesign --verify --verbose=2 ~/.beecodeai-<代号>/bin/beecodeai # 校验已装二进制签名
    codesign -dv --verbose=4 ~/.beecodeai-<代号>/bin/beecodeai      # 查看签名详情
    beecodeai daemon uninstall                                      # 移除 host + daemon 服务定义，保留数据与用户 config

### 3.5 Windows 本部署文件与服务管理（native host）

Windows 没有独立的 root host 进程，也没有 systemd/launchd：host 就是桌面 native host
（`beecodeai-desktop.exe --daemon-host`），由当前用户 Scheduled Task `BeeCodeAI Daemon v6` 登录启动，
用 Job Object 持有 daemon（`beecodeai.exe daemon run`）进程树。**host 固定、不随升级替换；升级只替换 `beecodeai.exe`。**

本部署文件（Windows；安装用户 = 当前登录用户）：

    %LOCALAPPDATA%\BeeCodeAI\beecodeai.exe            # daemon 二进制（升级只替换它）
    %LOCALAPPDATA%\BeeCodeAI\beecodeai-desktop.exe    # native host（固定不升级）
    %LOCALAPPDATA%\BeeCodeAI\logs\daemon.log          # daemon 与 host 日志
    %LOCALAPPDATA%\BeeCodeAI\beecodeai.exe.bak        # 升级中未提交二进制（成功/回滚后删除）
    %LOCALAPPDATA%\BeeCodeAI\beecodeai-task.xml.bak   # 升级前旧 Task 定义（仅按需重注册时存在）
    %LOCALAPPDATA%\BeeCodeAI\.beecodeai-upgrade-*     # 升级临时目录（每次收尾清理）
    %USERPROFILE%\.beecodeai-v6\daemon-config.json    # 连接配置（含 token）
    %USERPROFILE%\.beecodeai-v6\daemon.runtime.json   # 运行期端口（无 secret）

Scheduled Task：名称 `BeeCodeAI Daemon v6`；动作 `beecodeai-desktop.exe --daemon-host`；触发 AtLogOn；
当前用户、LogonType Interactive、RunLevel Limited（不需要管理员）。Task 定义唯一来源是
`beecodeai.exe daemon inspect --data-root %USERPROFILE%\.beecodeai-v6 --json` 的 `service.content`；
native host 升级时对比当前 Task 的 Execute/Arguments/WorkingDirectory/RunLevel，一致则跳过重注册。

查看与手动操作（PowerShell）：

    Get-ScheduledTask -TaskName 'BeeCodeAI Daemon v6' | Select-Object TaskName,State
    (Get-ScheduledTask -TaskName 'BeeCodeAI Daemon v6').Actions | Select-Object Execute,Arguments,WorkingDirectory
    Start-ScheduledTask -TaskName 'BeeCodeAI Daemon v6'     # 若 host 未在运行
    Get-Content "$env:LOCALAPPDATA\BeeCodeAI\logs\daemon.log" -Tail 200
    & "$env:LOCALAPPDATA\BeeCodeAI\beecodeai.exe" daemon status --json
    & "$env:LOCALAPPDATA\BeeCodeAI\beecodeai.exe" daemon inspect --data-root "$env:USERPROFILE\.beecodeai-v6" --json

升级与回滚（与 Linux/macOS 共用 Server 控制面；native host 每 10s sync）：

- 成功：下载 `beecodeai-windows-x64.exe` 校验 sha256 → 前检查 `--version`/`daemon inspect` → 停 Job 进程树并等到全部退出
  → 备份 `beecodeai.exe.bak` → 原子替换 → 按需重注册 Task → 重启 daemon（host 重新拉起自己的子进程，
  **不是** Stop/Start-ScheduledTask）→ 健康门禁（buildId==目标、register 收敛、连续约 30s）→ 删 `.bak`。
- 失败/坏包：还原 `.bak` + 旧 Task XML + 重启，二次 sync 报 `failed`，界面保留到用户重试。
- 升级全程不替换 `beecodeai-desktop.exe`、不跑 Setup、不需要管理员、不弹 UAC（首次安装的 Setup 才需要管理员）。
- **支持的构建范围**：Windows 自助升级只支持发布物含裸 daemon 制品（`beecodeai-windows-x64.exe`）的构建，即本特性首版起的构建。pre-T8 构建的 `windows-x64` 是 NSIS `BeeCodeAI-Setup.exe`，没有 hostSync、也没有裸 daemon 制品，因此**不支持降级/修复到该版本之前**。Server 端按 canonical target 名取制品并校验 Windows 目标必须是 `format=raw`；非裸 daemon 时按「制品缺失」置 `failed`，界面显示「升级失败，请重试」，不会去执行 Setup。

---

## 4. 回滚与排障

### 4.1 升级失败的自动回滚

- 替换前把当前二进制复制为 `~/.beecodeai-<代号>/bin/beecodeai.bak`（原子写）。**`.bak` 存在 = 有一次未提交的升级。**
- 后健康门禁要求 `/api/daemon/status` 可达、buildId == 目标、注册收敛，并稳定约 30s；失败则还原 `.bak` + 旧服务定义 + reload + restart，删除 `.bak`，二次 sync 上报 `status=failed + lastError`。
- host 在升级中途崩溃：下一次 run 启动自愈——有 `.bak` 时先跑健康门禁约 30s，不过则回滚并报 failed；通过则删除 `.bak` 视为上次已完成。
- 界面只显示「升级失败，请重试」；重试会重新置位目标。

### 4.2 排障动作

    beecodeai daemon status                 # Host 在线？已装版本？最近错误？是否升级进行中？
    beecodeai daemon logs -n 200            # host run 的逐条日志
    curl -sS http://127.0.0.1:<port>/api/daemon/status   # 本机健康（port 来自 daemon.runtime.json）
    sudo systemctl restart beecodeai-daemon-<代号>
    sudo systemctl start beecodeai-host-<代号>.timer     # 立即再跑一次升级
    cat ~/.beecodeai-<代号>/bin/beecodeai.bak >/dev/null 2>&1 && echo '有未提交升级'

- **用户 config 缺失/损坏**：host run 会用 root 副本 `/etc/beecodeai/beecodeai-host-<代号>.json` 原子重写 `daemon-config.json`（owner=安装用户、0600），无需手工恢复。
- **制品缺失**：Server 清目标并置 `failed`，`daemonLastError` 提示制品缺失；确认新包已正确复制到 `<data-dir>/server-artifacts/` 后重试。
- **端口被改回随机**：升级写服务定义会保留安装期显式端口（Linux：`Environment=BEECODEAI_PORT`；macOS：`<key>BEECODEAI_PORT</key>`）。若发现端口变了，Linux 检查旧 unit 是否还有该行（`grep BEECODEAI_PORT /etc/systemd/system/beecodeai-daemon-<代号>.service`）；macOS 检查 plist（`plutil -extract EnvironmentVariables.BEECODEAI_PORT raw /Library/LaunchDaemons/com.beecodeai.daemon.<代号>.plist`）。
- **资源档（CPU/内存/IO）跨升级**：`BEECODEAI_DAEMON_*` 是生成服务定义时读取的内部 env，不是受支持的安装合同；官方一行安装经 sudo 不转发这些 env。升级写定义只保留显式 `--port`，资源档以新版本默认值为准，避免把旧版本默认值永久钉死。需要固定资源策略时应在安装期显式配置并在升级前记录核对。
- **升级后 daemon 仍非 root**：daemon 与 Agent 子进程以安装用户运行；host 以 root 运行但只做白名单动作。

### 4.3 零残留检查

    ls ~/.beecodeai-<代号>/bin/                      # 正常只有 beecodeai；不应有 .bak / 下载临时文件
    ls /etc/systemd/system/.beecodeai-daemon-*.tmp 2>/dev/null   # 不应有临时定义
    systemctl is-active beecodeai-daemon-<代号> beecodeai-host-<代号>.timer

macOS：

    ls ~/.beecodeai-<代号>/bin/                       # 正常只有 beecodeai；不应有 .bak / 下载临时文件
    ls /Library/LaunchDaemons/ | grep beecodeai       # 不应有 *.plist.bak
    launchctl print system/com.beecodeai.host.<代号>  # host 已加载
    launchctl print system/com.beecodeai.daemon.<代号> # daemon 已加载

Windows：

    Get-ChildItem "$env:LOCALAPPDATA\BeeCodeAI" -Force | Where-Object { $_.Name -like '*.bak' -or $_.Name -like '.beecodeai-upgrade-*' }   # 应为空
    Get-ScheduledTask -TaskName 'BeeCodeAI Daemon v6' | Select-Object TaskName,State                                        # Task 存在

---

## 5. 验收（可复算）

Server 侧（人类会话）：

    POST /api/computer/status        { "id": <computerId> }   # installedBuildId / latestBuildId / syncStatus / lastError
    POST /api/computer/upgradeDaemon { "id": <computerId> }   # 置目标为最新版本

客户端（目标机）：

    beecodeai daemon status          # Host 已装版本 == 目标
    curl -sS http://127.0.0.1:$(jq -r .port ~/.beecodeai-<代号>/daemon.runtime.json)/api/daemon/status
    ps -o user= -p "$(pgrep -f 'daemon run' | head -1)"   # 非 root
    ls ~/.beecodeai-<代号>/bin/                            # 无 .bak

macOS 客户端：

    beecodeai daemon status                                    # Host 在线 / Host 已装版本；daemon 运行态
    launchctl print system/com.beecodeai.host.<代号>           # RunAtLoad=true / StartInterval=10 / 无 KeepAlive
    codesign --verify --verbose=2 ~/.beecodeai-<代号>/bin/beecodeai
    stat -f '%Su %Sp' ~/.beecodeai-<代号>/bin/beecodeai        # owner=安装用户、可执行
    ps -o user= -p "$(pgrep -f 'daemon run' | head -1)"        # 非 root

Windows 客户端：

    Get-ScheduledTask -TaskName 'BeeCodeAI Daemon v6' | Select-Object TaskName,State        # Running
    (Get-ScheduledTask -TaskName 'BeeCodeAI Daemon v6').Principal.RunLevel                  # Limited（不需要管理员）
    & "$env:LOCALAPPDATA\BeeCodeAI\beecodeai.exe" --version                                # == 目标 buildId
    Get-FileHash "$env:LOCALAPPDATA\BeeCodeAI\beecodeai-desktop.exe" -Algorithm SHA256      # host 前后一致（固定不变）
    Get-ChildItem "$env:LOCALAPPDATA\BeeCodeAI" -Force | Where-Object { $_.Name -like '*.bak' -or $_.Name -like '.beecodeai-upgrade-*' }   # 应为空

判据：`installedBuildId == 目标 buildId`、`syncStatus == ok`、`lastError == null`、daemon 进程非 root、`codesign --verify` 通过、无 `.bak`/临时文件残留。
