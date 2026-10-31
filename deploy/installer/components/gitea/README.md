# Gitea 组件

Gitea 只做 Git，是可选组件；runner 必须独立 VM，默认不装。

## 安装

先确保 postgres 和 server 已装：

    sudo ~/deploy/beecodeai-<d>/release/components/gitea/install.sh
    sudo ~/deploy/beecodeai-<d>/release/install.sh

第一步建 named volume `beecodeai-<d>_gitea-data`、写 `config/components/gitea/gitea.output.env` 和 admin 密码、建 OIDC source（含超管组映射）；第二步让 Server 读 Gitea endpoint 后重启。

数据在 volume 内，不再使用 `data/gitea` bind mount。admin 密码在 volume 根目录 `admin-password`；账号密码登录默认开启，admin 仅作服务账号/应急使用，不需要绑定 SSO。

## 配置

`config/components/gitea/gitea.output.env`：

- `GITEA_HTTP_PORT` 默认 13300
- `GITEA_SSH_PORT` 默认 13322
- `GITEA_ROOT_URL` 为空时按 PUBLIC_HOST + HTTP_PORT 生成
- `GITEA_ACTIONS_ENABLED`、`GITEA_PASSWORD_SIGNIN_ENABLED`（默认 1）、`GITEA_BASIC_AUTH_ENABLED`
- `GITEA_DB_EXTERNAL=1` 时填 `GITEA_DB_HOST/PORT/NAME/USER/SSL_MODE/NETWORK`；否则用同部署 postgres

修改后重跑组件 `install.sh`，再重跑安装器刷新 Server env。

## 卸载/重建

删 `config/components/gitea/gitea.output.env` 并重跑安装器可解绑；彻底删除 Gitea 数据要显式删 volume：

    docker volume rm beecodeai-<d>_gitea-data

## runner

runner 在独立 VM：

    scp -r release/components/gitea-runner <vm>:/tmp/
    sudo /tmp/gitea-runner/install.sh --images-dir <离线包>/images/<arch> \
      --endpoint-file <Server 生成的 registration env>

runner 数据在 `/var/lib/beecodeai-gitea-runner-<d>`。
