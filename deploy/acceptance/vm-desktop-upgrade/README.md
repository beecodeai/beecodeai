# VM acceptance: 桌面端改名后的干净安装与升级

systemd VM 验收：夜间 CI 的 `package-build` 在镜像 E2E 之后自动跑（`.gitea/workflows/ci-host.yml`），也可手工执行。用真实 libvirt VM + 真实 systemd，验证：
干净安装写出新命名契约、desktop/sync 正常、重装幂等、卸载只清新命名；给第二个包时再验证
升级中断后的 `.bak` 收敛。

## 前置

- KVM + libvirt（qemu:///system）+ passwordless sudo；cloud-localds、/usr/bin/qemu-img、virt-install。
- SSH key：`~/.ssh/id_ed25519.pub`（公钥注入 VM）。
- PostgreSQL 18 凭据已导出：PG_DATABASE_URL、PG_APP_DATABASE_URL。
- 一个构建目录：包含 daemon（beecodeai-linux-x64）、桌面端（beecodeai-desktop-linux-x64）与 metadata.json。
  可选第二个更新的构建目录，用于升级与中断恢复。

## 用法

    set -a; . /path/to/credential.env; set +a
    ./run.sh --sha <git sha> --package-dir <构建目录> [--next-package-dir <更新的构建目录>] [--bridge 192.168.122.1] [--deployment hu] [--evidence-dir <dir>] [--keep-vm] [--keep-env]

## 脚本内断言（逐项 fail-fast）

- **A 干净安装**：systemd 单元是 `beecodeai-desktop-<代号>.service/.timer`；ExecStart 为
  `<libexec>/beecodeai-desktop" "tick" "--data-root" <dataRoot>`；描述为 `BeeCodeAI Desktop (<代号>)`；
  没有 `beecodeai-host-*` 单元；`<dataRoot>/bin/beecodeai --version == buildId`；libexec sha == 包内桌面端 sha。
- **B sync**：journal 出现 `desktop/sync` 与 `action=none installedBuildId=<buildId>`；root-tick 有完成、无失败；无 unknown command。
- **C 接口**：`daemon status --json` 的 `desktop` 段有 unit/timer/timerActive，且**不携带** daemon 字段；
  `daemonBinary.installedBuildId == buildId`；`daemon inspect` 的 `service.path`/`content` 与磁盘单元一致（脚本内 diff）。
- **D 幂等重装**：重跑 `daemon install` 后 libexec sha 与 `daemon-config.json` sha 不变，timer 仍 active。
- **E 升级 + 中断**（给 `--next-package-dir` 时）：下发新构建 → 在 `.bak` 出现、MainPID 指向 libexec 时 kill -9 →
  下一轮用 `.bak` 收敛（版本为目标、`.bak` 清空、timer active），journal 含 `found uncommitted .bak`。
- **F 卸载**：`daemon uninstall` 后单元与单元文件消失，数据根保留。

## 人工步骤

- **控制面「已连接」截图**：脚本不截屏。用 `--keep-env` 保留环境后，用浏览器打开 webapp（acceptance 账号登录）
  进入「我的 → 电脑」页截图，然后手动停掉 acceptance env 并 destroy VM。

## 产物（evidence 目录）

A-install.txt、B-sync.txt、C-interfaces.txt、C4-unit-vs-inspect.txt、D-reinstall.txt、D2-reconfigure.txt、E-upgrade-interrupt.txt、F-uninstall.txt、summary.json。

## 安全与清理

- 只连接脚本自己启动的 acceptance Server；`--host` 必须是本机 default 网络桥地址（virbr0 预校验）。
- kill 前 guard MainPID>0 + `/proc/<pid>/exe` 校验，绝不对 0 发信号。
- daemonInstallConfig/token/密码只作命令参数，不打印、不进证据。
- 正常结束/报错时 finally 清理 env 与 VM；`--keep-env`/`--keep-vm` 例外，需自行清理。
