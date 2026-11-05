# CI runner

一个 gitea/runner 进程，直接跑在 CI 主机上（host 模式），服务两类门禁：PR 门禁（`.gitea/workflows/pr-gate.yml`）与夜间全量门禁（`.gitea/workflows/ci-host.yml`）。不在容器里跑，作业用的就是这台机器上的 node / bun / git / PostgreSQL。

## 装

用官方发布页的二进制（`gitea-runner-<版本>-linux-amd64`，下载后核对 `checksums.txt`）：

```bash
sudo install -m 0755 gitea-runner /usr/local/bin/gitea-runner
sudo mkdir -p /etc/beecodeai-ci-runner /var/lib/beecodeai-ci-runner
sudo install -m 0644 deploy/ci/config.example.yaml /etc/beecodeai-ci-runner/config.yaml
sudo install -m 0644 deploy/ci/beecodeai-ci-runner.service /etc/systemd/system/
sudo chown -R ubuntu:ubuntu /var/lib/beecodeai-ci-runner
```

## 注册

注册令牌由仓库管理员在 Gitea 的仓库 Settings → Actions → Runners 里生成（一次性）。令牌写进一个临时文件再传，避免出现在命令行参数里：

```bash
umask 077 && printf '%s' '<token>' > /tmp/runner-token
sudo -u ubuntu gitea-runner register --no-interactive \
  --instance http://beecodeai.tailnet-name.ts.net:13300 \
  --token-file /tmp/runner-token \
  --name ci-host \
  --config /etc/beecodeai-ci-runner/config.yaml
rm -f /tmp/runner-token
sudo systemctl daemon-reload && sudo systemctl enable --now beecodeai-ci-runner
```

注册结果写在 `runner.file`（默认 `/var/lib/beecodeai-ci-runner/.runner`）。删掉它再注册就换了身份，不会产生第二条记录。

## PR 门禁

`.gitea/workflows/pr-gate.yml`：PR 打开 / 更新时自动触发（也可手动 `tea actions workflows dispatch pr-gate.yml --ref <分支>`），约 50 秒；覆盖四模块格式 / lint / 类型、server + daemon `db:check`、RPC 契约、deploy 单测，以及开源检查（密钥 / 个人邮箱 / 私有词表）。硬超时 3 分钟。

开源检查看的是"本 PR 引入的全部内容"：`git rev-list --objects origin/<base>..HEAD` 里的所有 blob，包括中间提交写进去、后面又删掉的版本。所以"提交了敏感信息、下一个提交删掉"也会被拦住。

词表放在仓库变量 `OSS_DENYLIST`（多行，一行一个词），**不进仓库**；工作流运行时写到 runner 临时目录，扫完删除。变量缺失或为空时门禁直接失败，不会静默放行。

变量不是 secret：仓库维护者可见，而且 Gitea 会在步骤日志里原样回显，能看仓库日志的人都能看到这 18 个词。要求连成员都不可见时，改用 secret（变量换成 `secrets.OSS_DENYLIST`，其余不变）。

## 排障

- **作业日志**：Gitea 仓库 Actions 页面的 Run 里；失败时 workflow 最后一步会把各阶段日志头尾打出来。
- **PG 连不上**：这台机器的 PostgreSQL 只监听 `127.0.0.1`（`docker port pg17test` 可见）。workflow 里会把 `PG17_DATABASE_URL` / `PG17_APP_DATABASE_URL` 的 host 换成本机回环再用。
- **`Cannot find package 'ws'`**：`deploy/acceptance` 有自己的 `package.json`（声明了 `ws`），装依赖时要在那里跑 `npm ci`。不要用软链接、也不要在仓库根加 `node_modules` / `package.json` 来绕过——那是把局部问题变成全局约定。
- **改限额**：CPU/内存/nice 都在 `beecodeai-ci-runner.service` 里，改完 `daemon-reload` + `restart`。