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

## 模块

| 模块 | 内容 |
| --- | --- |
| 00-preflight | 检查用户/命令/网络/磁盘布局 |
| 10-system | 主机名、时区、免密 sudo、SSH key、apt full-upgrade、HWE 内核、基础软件 |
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

- enterprise.package_dir 指向离线包（含 deploy.sh、SHA256SUMS）。
- enterprise.public_url 为 IPv4 时绑定该 IP，为域名时绑定 0.0.0.0。
- API Key 从 enterprise.provider.api_key_env 指定的环境变量读取，不落配置文件。
- 管理员初始密码：优先用 enterprise.admin_password_file；否则自动生成并写入
  <数据目录>/provision-admin-password.txt（0600，root）。首次登录后请尽快修改。

## 约定

- 用普通管理员账号运行，内部按需 sudo；不要直接 root 运行。
- 模块幂等，可反复执行。
- 配置是唯一输入；不确定的键会被忽略，便于旧脚本读新配置。
- 只在安装期使用代理，90-cleanup 会尝试清理。
