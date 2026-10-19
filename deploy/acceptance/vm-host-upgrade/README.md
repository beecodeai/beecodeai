# VM acceptance: 旧 host + 新 daemon/server 兼容性（task 44220）

手工执行的 systemd VM 验收，**不进 CI**。用真实 libvirt VM + 真实 systemd，验证存量机器
（host 为独立 root 副本、旧 daemon host 入口）在 hostSync 升级 daemon 与手动 daemon install 后仍正常。
脚本对 A–E 逐项 fail-fast 断言，不做全文子串式弱检查。

## 前置

- KVM + libvirt（qemu:///system）+ passwordless sudo；cloud-localds、/usr/bin/qemu-img、virt-install。
- SSH key：~/.ssh/id_ed25519（公钥注入 VM）。
- PostgreSQL 17 凭据已导出：PG17_DATABASE_URL、PG17_APP_DATABASE_URL。
  beecodeai credential use --id 10 后会给出 0600 env 文件，set -a; source <file>; set +a。
- 三个构建输入：
  - --main-binary：main 分支 linux-x64 裸 daemon 二进制；
  - --main-sha：main 的 git SHA（脚本用二进制 --version 校验其后 12 位）；
  - --new-package-dir：目标 SHA 的 deploy/build-daemon.mjs --target linux-x64 产物目录（含 beecodeai-linux-x64.tar.gz + metadata.json）；
  - --sha：目标 product git SHA（必须与 metadata.gitSha 前缀一致）。

## 用法

    set -a; . /path/to/credential.env; set +a
    ./run.sh \
      --sha 8e188786e872889e35595adee00a73c955573fd0 \
      --main-sha ce1c3938e6f4d274228b2d08845df4e2a1e358ac \
      --main-binary /path/to/main/beecodeai-linux-x64 \
      --new-package-dir /path/to/new/dist/daemon \
      --bridge 192.168.122.1

可选：--deployment hu（默认）、--evidence-dir <dir>、--keep-vm、--keep-env（保留 VM 与 acceptance env 供人工截图；用完请手动清理）。

## 脚本内断言（逐项 fail-fast）

- A 基线：解析 UNIT/EXECSTART，要求 libexec 路径 + daemon host + dataRoot，且显式拒绝 --daemon-host；断言 daemon --version == main 版本、libexec sha == main 二进制 sha。
- B hostSync：daemon --version == 目标；libexec sha 与 host unit 内容 hash 前后不变；journal 含 action=install/download checksum verified/candidate --version/replaced daemon binary/health gate passed，且升级后出现 action=none installedBuildId=<目标>；无 unknown command；action=install 只出现一次。
- C 四接口：C1 解析 /api/daemon/status JSON，断言 status=ok、instanceId == daemon.runtime.json、buildId == 目标、register.state=registered；C2 断言 root-tick completed > 0 且 root-tick failed == 0；C3 解析 daemon inspect JSON，断言 buildId 与 service.path；C4 在脚本内 diff 已安装 daemon unit 与 inspect service.content。
- D 安装器：libexec sha 必须变化；新 host --build-id == 目标；daemon-config.json sha 不变；unit 含 --daemon-host；timer active。
- E 中断（独立 VM）：轮询 .bak，取 host MainPID（要求 >0）并校验 /proc/<pid>/exe 指向 libexec host 后才 kill -9；断言后续 tick 收敛（version=目标、.bak 清理、timer active）；journal 含 found uncommitted .bak 与 action=none installedBuildId=<目标>，无 unknown command。

## 人工步骤

- **控制面「已连接」截图**：脚本不截屏。用 --keep-env 保留环境后，用浏览器打开 webapp（acceptance 账号登录）进入「我的 → 电脑」页截图，然后手动停掉 acceptance env 并 destroy VM。

## 产物（evidence 目录）

A-baseline.txt、B-target.txt、B-upgrade.txt、C-interfaces.txt、C4-unit-vs-inspect.txt、D-installer.txt、E-interrupt.txt、summary.json。
summary.json 分开记录 mainGitSha / mainBinarySha / mainVersion / productSha / newBuildId。

## 安全与清理

- 只连接脚本自己启动的 acceptance Server；--host 必须是本机 default 网络桥地址（virbr0 预校验）。
- kill 前 guard MainPID>0 + /proc/<pid>/exe 校验，绝不对 0 发信号。
- daemonInstallConfig/token/密码只作命令参数，不打印、不进证据。
- 正常结束/报错时 finally 清理 env 与 VM；--keep-env/--keep-vm 例外，需自行清理。

## 构建命令参考

    # main 裸二进制
    cd <main-worktree>/daemon
    BEECODEAI_BUILD_ID=<ts>-<main-sha12> bun run build:production -- --output <out> --target linux-x64

    # 目标 SHA 完整包（含 beecodeai-desktop；需要 cargo-zigbuild + zig 0.15.x 在 PATH）
    cd <target-worktree>
    BEECODEAI_BUILD_ID=<ts>-<target-sha12> bun deploy/build-daemon.mjs --target linux-x64
