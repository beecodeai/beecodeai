# deploy/provision - 迷你主机交付预置

用 SSH 登录一台新装好的 Ubuntu 主机，跑一个脚本，把它配置成可交付的 BeeCodeAI 机器。

## 快速开始

    git clone <repo> && cd <repo>/deploy/provision
    cp provision.example.yaml provision.yaml
    $EDITOR provision.yaml
    # 如需联网代理（安装 docker/模型工具时）：编辑 network.proxy
    # API Key 只放环境变量
    export BEECODEAI_LLM_API_KEY=sk-...
    ./provision.sh --config provision.yaml

如果初始账号还没有免密 sudo：

    PROVISION_SUDO_PASSWORD_FILE=/path/to/pw ./provision.sh --config provision.yaml

主机名：`hostname: auto` 表示沿用安装期由 U 盘 autoinstall 设好的唯一名（推荐，见下）；留空表示不改；也可写显式名字。

## 装机 U 盘（新机自动安装 + 备份/数据）

`make-usb.sh` 把**官方 Ubuntu Desktop ISO 原样写入** U 盘，再建两个分区，做成一个盘三块用途
（**不修改官方 ISO**）：

| 分区 | 内容 | 说明 |
| --- | --- | --- |
| ① ISO 槽位 | 官方 ISO（原样 dd） | 预留固定大小（默认 12GB），换 ISO / 重装用 |
| ② `CIDATA` | `autoinstall/user-data` + `meta-data` | ISO9660，固定 64 MiB；ISO9660 只读、不会被固件列为可启动项，避免 BIOS 里多出启动条目 |
| ③ `beecodeai-backup` | 备份 / 数据卷 | ext4，剩余全部空间；带哨兵，可放企业离线包 |

    sudo ./make-usb.sh --list                    # 列出候选 U 盘
    sudo ./make-usb.sh \
      --iso ~/ubuntu-24.04.5.1-desktop-amd64.iso \
      --device /dev/sdX \
      --expect-model "USB DISK" --expect-serial 0123456789 --expect-size 64 \
      --password '<每台口令>'

- 目标已是本脚本做出来的标准盘时，默认只**换 ISO + 用本仓库最新模板重写 ②**，保留 ③（备份 / 数据 / 企业包）；`--wipe` 才整盘重做。新 ISO 超出 ① 槽位会直接报错（加大 `--iso-slot` 后 `--wipe` 重做）。
- `--package <离线包目录>` 把企业离线包拷到 ③ 的 `packages/<目录名>/`，与交付 CDN 布局对齐（供自助升级）。
- `--offline-packages <deb 目录>` 把装机所需 deb 做成 ③ 上的本地 apt 仓库 `offline/apt/`（含 `Packages`/`Packages.gz`）。官方 ISO 自带 noble 源，但**不含 openssh**；补上 `openssh-server`、`openssh-sftp-server`、`openssh-client` 即可离线装上 SSH，整个装机过程不需要外网。

  用 `collect-offline-packages.sh <输出目录>` 收集这套 deb：在一台**与目标 ISO 同一 Ubuntu 版本**、能联网的机器上跑，它 `apt-get download` 出这几个包。这些 deb 必须来自**与所用 ISO 同一个 noble 源（同版本）**，才能在 ISO 基础系统的 libc6/libssl3 等依赖上被 apt 解析；换 ISO 后源版本会变，**必须重跑并重新 `--offline-packages` 制作 U 盘**。fresh 和「换 ISO 保留 ③」两条路径都会刷新 ③ 的 `offline/apt/`。
- 未给 `--password` 且盘上已有配置时，换 ISO 会沿用盘上现有口令哈希，不会重置成默认值。

**目标机分区规格**（安装期由 `early-commands` 按实际盘/内存写入；单位一律 **GiB** = 2³⁰ 字节）：

| 分区 | 尺寸（GiB） | 文件系统 | 说明 |
| --- | --- | --- | --- |
| EFI | 1 | fat32 | /boot/efi |
| swap | ⌊MemTotal_GiB / 2⌋（≥1） | swap | 按内存动态；不用 swapfile |
| `/` | 150（盘 ≥ 400 GiB）或 100（盘 < 400 GiB） | ext4 | 按盘大小自适应 |
| `/home` | 剩余（≥16） | btrfs | 装好后由 `20-storage` 建 @home/@snapshots + btrbk |

> 磁盘容不下 `EFI 1 + swap + /` + `/home ≥ 16` 时，安装前直接报错（fail loud）。改尺寸须同时改 `user-data` 与本表；`tests/run.sh` 有断言。

每台机器的手动步骤（尽量少）：

1. BIOS 里选 U 盘启动（一次性设置）。
2. 「回顾您的选择」确认页点一次「安装」。
3. 装完重启，有线 SSH 登录 `ubuntu`，跑 `./provision.sh --config provision.yaml`。

安装期由 `user-data` 的 `early-commands` 自动完成三件事：

- **动态选盘**：探测唯一一块非 USB 整盘并写入 storage 配置；0 块或多块直接报错停止（不会误擦别的盘）。
- **动态 hostname**：读 DMI 序列号（异常退到非 lo 网卡 MAC）取哈希，命名为 `beecodeai-xxxx`，首次启动即生效。
- **动态分区尺寸**：按目标盘大小定 `/`（≥400 GiB 用 150 GiB，否则 100 GiB），按 `MemTotal` 一半定 swap；并校验磁盘容得下（`1 + swap + / + /home≥16`），放不下直接报错。契约见上表。
- **离线装机**：`ssh.install-server` 关闭（ISO 无 openssh，联网装必失败 `exit 100`），改由 `late-commands` 挂载 ③、把 `offline/apt/` 拷进目标并临时只用本地源，`apt-get install openssh-server` 离线装上；装完恢复目标原有 apt 源。`updates` 由安装器默认的镜像离线兜底跳过。目标机不接外网也能装到完成，日志见目标机 `/var/log/bcai-offline.log`。

口令：模板里只放占位 `__PASSWORD_HASH__`，`make-usb.sh --password`（默认 `ubuntu`）生成
SHA-512 crypt 哈希后替换。默认口令偏弱：交付客户前建议用 `--password` 指定每台口令，
并提醒客户首登改密。`--password-hash` 可直接给哈希；明文参数会留在 shell history。

注意：`--wipe` 或非标准盘会完全清空目标设备；务必先 `--list`，再用 `--expect-model/serial/size` 锁定设备。

## 模块

| 模块 | 内容 |
| --- | --- |
| 00-preflight | 检查用户/命令/网络/磁盘布局 |
| 10-system | 主机名（`auto` 沿用安装期唯一名）、时区、免密 sudo、SSH key、apt full-upgrade、HWE 内核、基础软件 |
| 20-storage | BTRFS：@home/@snapshots、缓存与数据子卷、fstab、btrbk 每日快照 |
| 30-services | Docker（数据目录在 /home）、libvirt、multipass |
| 40-remote | Tailscale、Mihomo（仅安装，不配置不启动） |
| 50-toolchain | Node、mise、各 runtime、uv 工具、starship/tmux/bashrc、可选 Android/Flutter |
| 60-enterprise | 离线包校验、部署企业版 Server、通过 API 预置管理员/Computer/Daemon/Provider/Agent |
| 90-cleanup | 清理安装期代理与历史，打印最终状态 |

支持单独重跑：

    ./provision.sh --config provision.yaml --only 30-services
    ./provision.sh --config provision.yaml --skip 50-toolchain
    ./provision.sh --config provision.yaml --resume     # 跳过上次已完成模块
    ./provision.sh --config provision.yaml --dry-run    # 只打印动作

## /home 从 BTRFS 顶层切换为 @home

脚本用 mount --bind 把 /home 立即切到 @home，无需重启；fstab 同时写入 subvol=@home，下次重启后是正常挂载。
若 bind 后子卷判定失败，模块返回 3，脚本提示重启后重跑（重启后 20-storage 会识别为已转换并继续）。

## 企业版预置

- enterprise.package_dir 指向离线包（含 install.sh、SHA256SUMS）。
- enterprise.public_url 推荐 `auto`：按默认路由探测本机局域网 IPv4，客户机上的 Daemon 用它访问；也可显式写 `http://<ip>:9630`（IPv4 绑定该 IP，域名绑定 0.0.0.0）。客户网络换 IP 后需重跑或改用固定 IP。
- API Key 从 enterprise.provider.api_key_env 指定的环境变量读取，不落配置文件。
- 管理员初始密码：优先用 enterprise.admin_password_file；否则自动生成并写入
  <数据目录>/provision-admin-password.txt（0600，root）。首次登录后请尽快修改。

## 约定

- 用普通管理员账号运行，内部按需 sudo；不要直接 root 运行。
- 模块幂等，可反复执行。
- 配置是唯一输入；不确定的键会被忽略，便于旧脚本读新配置。
- 只在安装期使用代理，90-cleanup 会尝试清理。
