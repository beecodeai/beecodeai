# Runtime 标准测试

`beecodeai-runtime-test` 是位于被测系统外的标准测试入口。它只通过 Server 的正式 HTTP/WS
协议操作产品；浏览器可以用于人工查看本轮临时 Webapp，但不参与执行或评分。

## L2 Provider 配置生成

L2 `beecodeai daemon verify-runtime` 不手写 Provider JSON。使用标准测试相同的单一 0600 env
模板，一次生成九个 Runtime 的私有配置：

```bash
cd deploy/acceptance
npm run generate-provider-configs -- \
  --env-file=/secure/provider.env \
  --output-dir=/secure/runtime-provider-configs

beecodeai daemon verify-runtime \
  --runtime codex \
  --provider-config /secure/runtime-provider-configs/codex.json
```

生成器自动为 Codex、OpenCode 和 MiMo 写入固定的非敏感验收 `modelProviderId`；密钥值只写入
0600 配置文件，不输出到日志。

## 本地源码模式

要求 Node.js 24、Bun、仓库依赖，以及 PostgreSQL 17 的管理连接和受限应用连接：

```bash
source /secure/postgres.env
node deploy/acceptance/bin/beecodeai-runtime-test.mjs doctor \
  --runtime=claude \
  --env-file=/secure/provider.env

node deploy/acceptance/bin/beecodeai-runtime-test.mjs run --local \
  --runtime=claude \
  --profile=quick \
  --env-file=/secure/provider.env
```

`run --local` 构建并启动真实 Server、Daemon、Webapp production entry，为本轮创建独立数据库、
Daemon data root、attachment root、fixture Repo 和三个 loopback 端口。Daemon 沿用当前用户的
HOME，使 Runtime 原生状态和宿主平台 CLI 登录态与正式运行环境一致。结束后回收本轮拥有的资源，
报告保留在 `tmp/runtime-test/reports/<run-id>/`。

需要让同一局域网内的 APP/浏览器连接本地环境时，可显式指定控制机 LAN 地址；Server 会绑定
`0.0.0.0`，Daemon 仍只在 loopback 提供回连端口：

```bash
node deploy/acceptance/bin/beecodeai-runtime-test.mjs run --local \
  --host 192.0.2.20 --runtime=claude --profile=full --env-file=/secure/provider.env
```

本地环境的 Server、Webapp、Daemon 输出会分别追加到本轮报告目录的 `server.log`、`webapp.log`、
`daemon.log`。

需要人工保留环境时，使用前台入口：

```bash
node deploy/acceptance/bin/beecodeai-runtime-test.mjs environment start
```

readiness 完成后会输出 Webapp、Server、Daemon 和 manifest 路径；`Ctrl-C` 触发 teardown。

## 正式制品模式

`node deploy/build-all.mjs` 在 `dist/acceptance/` 输出：

- `beecodeai-runtime-test.tar.gz`：Linux 控制机使用的自包含 Verifier bundle；
- `beecodeai-runtime-test.audit.json`：与同一 Build ID、Git SHA 绑定的 SHA-256 和体积。

目标 Windows/macOS/Linux Computer 不安装 Node.js、Bun、源码或考卷。部署控制器只负责把同一次
`build-all` 的 Server/Daemon 制品放入受控 tailnet、启动 supervisor、创建本轮 fixture Repo，
并生成 `formal-target` manifest。每道题和两次故障注入仍全部由控制机 Verifier 通过 Server
HTTP/WS 完成；SSH/WinRM 不参与逐题控制。

正式 Server 使用 `BEECODEAI_SERVER_ENV=acceptance`，并显式设置
`BEECODEAI_SERVER_WEB_ROOT=/app/web`；目标 Daemon 使用 `BEECODEAI_ENV=acceptance`。其他环境的
方法表不包含故障 RPC。

```bash
./bin/beecodeai-runtime-test.mjs doctor \
  --manifest=/controller/run/target.json \
  --runtime=claude \
  --env-file=/secure/provider.env

./bin/beecodeai-runtime-test.mjs verify \
  --manifest=/controller/run/target.json \
  --runtime=claude \
  --profile=full \
  --env-file=/secure/provider.env
```

`formal-target` manifest 必须绑定 target、Computer、平台/架构、Server URL、控制机报告目录、目标
fixture Repo 路径，以及同一轮 Server、Daemon、Verifier 的制品 SHA。Provider credential 只留在
控制机；日志、evidence 和报告不得包含 key、Base URL 或 Model 值。

manifest 由同一次 `build-all` 的 dist 事实自动生成，不手写 buildId 或 SHA：

```bash
./bin/generate-target-manifest.mjs --dist=/controller/dist \
  --target-id=macbook-1 --server-url=https://server.example \
  --report-root=/controller/reports/run-1 \
  --fixture-repo-root=/Users/tester/fixture/run-1 \
  --computer-id=42 --platform=macos --architecture=arm64 \
  --output=/controller/run/target.json
```

生产部署不得开启 acceptance 环境；部署完成后使用同一 bundle 的 `doctor`，再以 `--profile=quick`
运行前四题。`full` 仅用于隔离的 acceptance 环境。

## 固定考卷

- `kickoff`：证明新 Task 的首次 Server → Daemon → Worker → Runtime → comment 全链路。
- `follow-up-and-tool`：同一 Session 两轮记忆，并通过 Server Workfile route 精确读取交付文件。
- `interrupt-and-continue`：活跃 turn 中断后必须 durable aborted，且同一身份可以继续完成新 turn。
- `close-and-resume`：关闭后复用同一 Session 和 Runtime 原生会话，复述关闭前上下文。
- `worker-crash-recovery`：终止 current Worker，验证 replay、dead terminal、新 Worker 和身份不变。
- `daemon-crash-and-resume`：终止 Daemon，验证 generation 换代、replay 和原 Runtime 会话恢复。

`quick` 运行前四题，`full` 运行全部六题。每题使用 `1000`–`9999` 的随机数字；同一题对所有
Runtime 使用相同的 Runtime-neutral 题面。一次运行只允许一个 target、一个 Computer 和一个
profile，不跨 SHA、制品或考卷拼接结果。
