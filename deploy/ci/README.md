# CI runner（ci-runner-host）

一个 gitea/runner 进程，直接跑在 ci-runner-host 上（host 模式），只服务 CI 门禁：拉代码、装依赖、跑 `node deploy/test-metrics.mjs run`。不在容器里跑，作业用的就是这台机器上的 node / bun / git / PostgreSQL。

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
  --name ci-runner-host-host \
  --config /etc/beecodeai-ci-runner/config.yaml
rm -f /tmp/runner-token
sudo systemctl daemon-reload && sudo systemctl enable --now beecodeai-ci-runner
```

注册结果写在 `runner.file`（默认 `/var/lib/beecodeai-ci-runner/.runner`）。删掉它再注册就换了身份，不会产生第二条记录。

## 排障

- **作业日志**：Gitea 仓库 Actions 页面的 Run 里；失败时 workflow 最后一步会把各阶段日志头尾打出来。
- **PG 连不上**：这台机器的 PostgreSQL 只监听 `127.0.0.1`（`docker port pg17test` 可见）。workflow 里会把 `PG17_DATABASE_URL` / `PG17_APP_DATABASE_URL` 的 host 换成本机回环再用。
- **`Cannot find package 'ws'`**：`deploy/acceptance` 有自己的 `package.json`（声明了 `ws`），装依赖时要在那里跑 `npm ci`。不要用软链接、也不要在仓库根加 `node_modules` / `package.json` 来绕过——那是把局部问题变成全局约定。
- **改限额**：CPU/内存/nice 都在 `beecodeai-ci-runner.service` 里，改完 `daemon-reload` + `restart`。