# BeeCodeAI 企业版离线包

本目录由 `node deploy/release.mjs` 从已构建的 `dist/` 组装，用于 U 盘 / 预装交付；本步骤不做任何上传。

## 目录内容

    deploy.sh                      Server 部署脚本（安装 / 升级 / status / uninstall）
    server.docker                  Server 镜像（docker image save | gzip）
    images/postgres17.docker       PostgreSQL 17.11 依赖镜像（docker image save）
    images/meilisearch.docker      Meilisearch v1.53.1 依赖镜像（docker image save）
    server-artifacts/<buildId>/    与客户 Server 托管目录同构（扁平），静态前缀 /dl
    SHA256SUMS                     本目录所有文件的 sha256
    RUNBOOK.md                     本文件

## 校验

在包根目录执行：

    sha256sum -c SHA256SUMS

全部显示 OK 才可交付。

## 拷贝到目标机（U 盘 / 预装）

1. 把整个 `beecodeai-enterprise-<buildId>/` 目录拷贝到目标 Linux 机器（U 盘挂载或预装镜像内）。
2. 目标机需要 Docker（含 compose 插件）与足够磁盘；企业网络先行打通 Tailscale/VPN。
3. 进入包根目录执行 `./deploy.sh install`（可用 `--public-url`、`--port`、`--data-dir`、`--skip-meilisearch`），详见 `./deploy.sh --help` 与 Server 部署文档。
4. 首装完成后 deploy.sh 会打印访问 URL 与 bootstrap code。

## 后续升级

- Server：用新离线包无参重跑 `./deploy.sh`（数据卷保留，migration 由 Server 启动自动执行）。
- daemon：Server 升级后，新 build 会出现在 `server-artifacts/<buildId>/`，客户端按 `/dl/<buildId>/install.sh` 或界面「升级」获取。
- 旧 build 目录保留，由运维按需手动删除。

## 约束

- 无 CDN / 对象存储上传；无自定义下载 API；不引入 semver，版本只用 Build ID。
- `server-artifacts/<buildId>/` 内只有一份元数据 `metadata.json`，构建期 audit 不进入发布目录。
