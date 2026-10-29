# Gitea Runner（独立组件，VM）

Gitea 只做 Git；这个组件在**独立 VM** 上跑一个 act_runner，用 VM 自己的
Docker 和 `/var/run/docker.sock`。Runner 被攻破的边界是 VM，不是 Server 主机。

## 前提

- 专用 VM（`systemd-detect-virt --vm` 通过；非 VM 会被拒绝，测试可设
  `GITEA_RUNNER_ALLOW_NON_VM=1`），Docker Engine + Compose v2。
- VM 能访问 Gitea（`GITEA_INSTANCE_URL`），不能访问 Server / PostgreSQL /
  Meilisearch；不要放任何 Server 凭据。
- Gitea 侧 `GITEA_ACTIONS_ENABLED=1`，Server install 已生成
  `config/components/gitea-runner-registration.env`（org 级注册令牌），并随包
  带到 VM 的 `config/components/`。

## 安装

```bash
sudo ./components/gitea-runner/install.sh
```

读取顺序：`components/gitea-runner/gitea-runner.env` > 端点文件 > 默认值。
照抄 `gitea-runner.env.example` 只填 token 时，URL / 部署名来自端点文件。

产物：

- 容器 `beecodeai-gitea-runner-<DEPLOYMENT>`，网络同名；
- 数据 `data/gitea-runner-<DEPLOYMENT>`（0700），`.runner` 0600；
- `config.yaml`、`.env` 均 0600。

## 升级 / 卸载

- 升级：替换组件目录与两个镜像后重跑 install；已有 `.runner` 会复用。
- 换注册令牌：先 `docker compose --env-file data/gitea-runner-<DEPLOYMENT>/.env -f components/gitea-runner/compose.yaml down`，
  删 `data/gitea-runner-<DEPLOYMENT>/.runner`，再重跑 install。
- 卸载：`docker compose ... down`；删 `data/gitea-runner-<DEPLOYMENT>`；在 Gitea
  组织设置里删掉离线 Runner 记录。

## Workflow 与离线

- 默认 job 镜像 `node:24-bookworm-slim`。`actions/checkout` 走 Gitea REST 归档，
  **不需要 git**；submodules / LFS / 稀疏 checkout 需要 git，请自带含 git 的镜像并设
  `GITEA_RUNNER_JOB_IMAGE`（先在 VM 上 `docker load`）。
- action 代码默认从 github.com clone（`DEFAULT_ACTIONS_URL=github`）。VM 不通外网时，
  不含 `uses:` 的 workflow 可跑；含 `uses:` 会明确失败。离线 action 源（自建 mirror
  或本地 bundle）不在本组件默认范围内，需要时在 Gitea 侧配置 `DEFAULT_ACTIONS_URL`。

## 排障

- `docker compose --env-file data/gitea-runner-<DEPLOYMENT>/.env -f components/gitea-runner/compose.yaml logs --tail=100`
- 注册失败先查：Gitea 可达、token 未过期、org 名一致、`GITEA_ACTIONS_ENABLED=1`。
