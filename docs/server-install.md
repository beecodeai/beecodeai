# Server 安装与升级（一页命令）

适用：企业私有化 / 自托管 Server，Linux + Docker。完整手册见 [enterprise-runbook.md](./enterprise-runbook.md)。

## 三种路径

| 用户 | 当前方式 |
|---|---|
| 免费开源用户 | 一行命令（见「在线安装」）。公共镜像已发布到 `ccr.ccs.tencentyun.com/beecodeai`，匿名可拉；不要照搬仓库根 `compose.yaml` 上线（它是本地试用）。 |
| 企业私有化 | 离线包 `sudo ./deploy.sh`（Ubuntu 上自动装 Docker，见下） |
| 内部/开发（有源码访问权） | 源码构建预览（见文末；不是免费用户的正式安装） |

## 企业私有化：前置

- Ubuntu 主机（包内 `docker-install` 只支持 Ubuntu；其它发行版请先自行安装 Docker Engine + Compose v2）。
- 能访问 `mirrors.aliyun.com`（自动装 Docker 用）；已预装 Docker Engine + Compose v2 的主机不需要联网。
- 端口 9630 空闲；客户端设备能访问 Server。
- 数据目录所在分区剩余不少于 2 GiB。

## 企业私有化：安装（一条命令）

```bash
cd beecodeai-enterprise-<buildId>
sudo ./deploy.sh
```

- 没装 Docker 时自动调用包内 `docker-install`（阿里云 Docker CE 镜像）；
- **离线镜像**：包内 `server.docker` 与 `images/*.docker` 由 `deploy.sh` 自动 `docker load`；Compose 使用 `pull_policy: never`，**不会联网拉镜像**。只有 Docker Engine 或 Compose v2 未装时，才需要访问 `mirrors.aliyun.com`。
- 自动生成数据库口令、主密钥与 bootstrap code，起 PostgreSQL、Meilisearch、Server，并执行 migration；
- 结束会打印：
  - `Access URL`（优先 Tailscale MagicDNS 名称）
  - 如果还有另一个可达地址，会再打印 `Tailscale URL` 或 `LAN URL`；只有一个地址时就是 `Access URL`
  - `Bootstrap code`（首次管理员登录码）
- 打开 `Access URL`（或追加的地址），用 bootstrap code 创建管理员。

验收：

```bash
curl -sS -X POST -H 'content-type: application/json' -d '{}' http://<地址>:9630/api/server/health
curl -sS -o /dev/null -w '%{http_code} %{content_type}\n' http://<地址>:9630/dl/<buildId>/metadata.json
```

## 企业私有化：升级（一条命令 + 先备份）

```bash
# 1) 升级前先跑一次现成备份（装了备份组件才有）
sudo systemctl start beecodeai-backup-<代号>.service
# 2) 用新离线包重跑
cd beecodeai-enterprise-<newBuildId>
sudo ./deploy.sh
```

- 默认部署 `default`；自定义代号加 `--deployment <代号>`。
- 按 `COMPONENTS` 升级各组件（默认 PostgreSQL / Meilisearch / Server / Gitea）；每个组件只重建自己的容器，数据卷不动。migration 随 Server 启动自动执行（单向，必须先备份）。

## 状态与回滚

- `status` 的 `Server version` 是**最后一次成功升级**的版本；health 失败时不会推进版本。
- 推荐回滚：用旧离线包重跑 `sudo ./deploy.sh`；只回滚 Server 时用旧 buildId：

```bash
sudo ./deploy.sh server upgrade --deployment <代号> --image beecodeai-server:<旧buildId>
```

回滚不回滚数据库 migration；需要数据回退时按备份恢复。

## 常见卡点

| 卡点 | 处理 |
|---|---|
| Docker 装不上 | `docker-install` 只支持 Ubuntu，且要能访问 `mirrors.aliyun.com`；完全离线请先预装 Docker Engine + Compose v2 |
| 地址打不开 | 首装先打印 `Access URL`；有另一个可达地址时才追加 `Tailscale URL` 或 `LAN URL`，试能通的那个；Server 监听 0.0.0.0 |
| 端口占用 | 换端口：`sudo ./deploy.sh --port 9631`（首次）；或释放 9630 |
| 装错地址 | `sudo ./deploy.sh --public-url http://<正确地址>:9630` 重跑升级 |
| 防火墙 | 放行 9630；对外生产用 TLS 反代或 Tailscale/WireGuard |
| 首装失败 | 重跑同一条命令；数据目录脏了按报错提示清理 |

## 内部/开发预览（不是免费用户的正式安装）

> 仅限有源码访问权的人做开发/联调。公共仓库 `guyskk/beecodeai` 当前只有 daemon/webapp，没有 Server 代码与 `compose.yaml`，免费用户拿不到；不要把它当正式安装推荐给用户。
>
> 仓库根 `compose.yaml` 是**本地试用**：DB 口令与主密钥写死、buildId 是占位值、不含 Meilisearch（搜索需另配）。上线前必须替换口令/主密钥、使用真实 buildId、按需配置 Meilisearch。

```bash
# 本地/开发预览（不是生产安装）
git clone <仓库地址> && cd beecodeai
docker compose up -d --build

# 升级
cd beecodeai && git pull && docker compose up -d --build
```

## 在线安装（公共镜像）

镜像已发布到 `ccr.ccs.tencentyun.com/beecodeai`（6 个公共仓库，匿名可拉）。一行安装：

```bash
curl -fsSL https://code.ezboti.com/install.sh | sh
```

- 默认装 Server + PostgreSQL + Meilisearch + Gitea + act_runner；用 `--no-gitea` 精简、`--no-runner` 只关 CI；
- macOS（OrbStack）默认不含 Gitea；Gitea 仅 Linux；
- `--deployment <代号>` 支持同一主机多部署；`--version <buildId>` 固定版本、`--latest` 回最新；
- 升级 = 重跑同一行命令。

`install.sh` 随官网部署上线；未上线前请使用企业离线包或上面的内部/开发预览。
