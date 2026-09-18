# 企业版 Server 部署与升级（deploy.sh）

本片段覆盖企业离线包内的 Server 部署脚本。完整运维 RUNBOOK 由 T6 汇总；本文件只写 Server 侧。

## 前提

- Linux 部署主机，安装 Docker Engine 与 Docker Compose v2。
- 部署主机与客户端电脑、手机加入同一 Tailscale/VPN。
- 企业离线包目录 beecodeai-enterprise-BUILD_ID/，包含：
  deploy.sh、server.docker、images/postgres17.docker、images/meilisearch.docker、
  server-artifacts/BUILD_ID/、SHA256SUMS。
- 数据目录所在分区剩余不少于 2 GiB，端口 9630 空闲（可用 --port 调整）。

## 校验离线包

    cd beecodeai-enterprise-BUILD_ID
    sha256sum -c SHA256SUMS

## 首装

    sudo ./deploy.sh
    # 或显式参数：
    sudo ./deploy.sh install --deployment default --port 9630 --public-url http://TAILNET_IP:9630

参数：

- --deployment：部署代号，默认 default；决定 Compose 项目、容器名、数据卷与状态文件名。
- --port：宿主监听端口，默认 9630。
- --public-url：App/浏览器/daemon 使用的地址，默认取 Tailscale 主 IP。
- --data-dir：数据目录，默认安装用户 HOME 下的 beecodeai-deploy。
- --skip-meilisearch：不启动 Meilisearch；搜索在 App 内配置。
- --external-env-file：复用外部 PostgreSQL/Meilisearch，不创建/不启动/不管理依赖容器与卷（见「复用外部依赖」）。
- --external-network：external 模式使用的已有 Docker 网络名。

行为：

- 首装生成 DB 密码、Meilisearch master key 和 8 位 bootstrap code，写入
  DATA_DIR/deploy.DEPLOYMENT.env（权限 0600）；密钥不打印，只打印 bootstrap code。
- 只执行 docker load 加载包内镜像，Compose 使用 pull_policy: never，断网可安装。
- 用 Docker Compose 启动 PostgreSQL 17、Meilisearch、Server，并等待 Server health。
- 把包内 server-artifacts/BUILD_ID/ 目录以「先写 BUILD_ID.staging 再原子 rename」复制到
  DATA_DIR/server-artifacts/；重跑保留历史版本。
- 制品目录以只读方式挂载到容器 /var/lib/beecodeai-server/artifacts，
  由 Server 以 /dl/BUILD_ID/<file> 静态托管，不新增下载 API。

## 复用外部依赖（external 模式）

企业已有 PostgreSQL 17 / Meilisearch 时，用 `--external-env-file` 复用；该模式在首装时选定，之后不可切换。外部 env 文件只读取四个键，与旧单容器部署的 `SERVER_ENV_FILE` 合同一致：

    BEECODEAI_SERVER_DATABASE_URL=postgresql://<user>:<password>@<host>:5432/<db>
    BEECODEAI_SERVER_MEILISEARCH_URL=http://<host>:7700
    BEECODEAI_SERVER_MEILISEARCH_API_KEY=<key>
    BEECODEAI_SERVER_MEILISEARCH_INDEX=tasks

    sudo ./deploy.sh install --deployment default --port 9630 \
      --public-url http://TAILNET_IP:9630 \
      --external-env-file /secure/beecodeai-server.env \
      --external-network shared

- DB URL 必须是 postgres(ql)://，Meili URL 必须是 http(s)://；Meili 三项可省，缺省时搜索降级、之后在 App 内配置。
- env 文件原样复制到 DATA_DIR/external.DEPLOYMENT.env（0600），运行期只读该副本；连接串与 key 不写入状态文件、不打印。
- external 模式下 Compose 只含 Server 服务：无 postgres/meilisearch service、无依赖卷、无 depends_on；只 docker load server.docker。
- 值中的 `$` 与单引号按 Compose 规则转义。
- upgrade 只重建 Server，可用 `--external-env-file` 刷新外部配置；status 增加 `Dependencies:` 行；uninstall 只删本部署 Server 容器与网络，绝不删除外部依赖及其数据。

## 访问与验收

    # Server health（POST）
    curl -sS -X POST http://TAILNET_IP:9630/api/server/health

    # 制品静态文件（GET，状态码应为 200，不能是 SPA 的 200 text/html）
    curl -sS -o /dev/null -w '%{http_code} %{content_type}\n' \
      http://TAILNET_IP:9630/dl/BUILD_ID/metadata.json

浏览器打开 --public-url，用 bootstrap code 创建首位管理员。

浏览器 E2E（真实 Server 容器）：

    BEECODEAI_SERVER_URL=http://TAILNET_IP:9630 \
    BEECODEAI_SERVER_DEPLOYMENT=<代号> \
    npm --prefix webapp run test:e2e:server -- \
      --human-env-file=/secure/human.env \
      --server-env-file=/secure/beecodeai-server.env

## 升级

    # 用新离线包替换旧包内容后，无参重跑即升级
    sudo ./deploy.sh

- 只重建 Server 容器；PostgreSQL 17 与 Meilisearch（external 模式为外部实例）不动。
- external 模式可加 `--external-env-file` 刷新外部配置。
- 数据卷不删除；Server 启动自动执行数据库 migration。
- 新 daemon build 目录追加到 DATA_DIR/server-artifacts/，旧 build 目录保留。

## 回滚

旧 Server 镜像仍在本机。把 DATA_DIR/compose.DEPLOYMENT.yaml 中 server 的 image 改为旧
buildId 后重建 Server（数据库 migration 不自动降级）：

    docker compose -p beecodeai-DEPLOYMENT -f DATA_DIR/compose.DEPLOYMENT.yaml up -d

## 状态与卸载

    sudo ./deploy.sh status
    sudo ./deploy.sh uninstall

- status 打印部署信息、制品版本、容器状态与 Server health。
- status 打印 `Dependencies:` 行区分 bundled / external。
- uninstall 只删除本部署容器与网络，保留数据卷、制品目录和状态文件；external 模式不触碰外部 PG/Meili 及其数据。

## 排障

- 端口被占用：改用其他 --port，或先停冲突服务。
- 磁盘不足：清理 DATA_DIR 或数据卷后重试。
- Server 不健康：docker ps 查看 beecodeai-server-DEPLOYMENT，docker logs 查看原因。
- /dl 返回 404：确认 DATA_DIR/server-artifacts/BUILD_ID/metadata.json 存在，
  且 metadata.buildId 等于目录名；非规范或不匹配的目录会被跳过。
- 新增 daemon 版本后无需重启 Server，Server 每次扫描制品目录（见 T3）。

## 安全边界

- /dl 是公开只读静态文件，不做鉴权、签名链接、CDN 或防下载。
- DATA_DIR/deploy.DEPLOYMENT.env 含数据库与 Meilisearch 密钥，权限 0600，不得外传。
