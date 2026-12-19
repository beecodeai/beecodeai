# Runtime 标准测试

`beecodeai-runtime-test` 是位于被测系统外的标准测试入口。它只通过 Server 的正式 HTTP/WS
协议操作产品；浏览器可以用于人工查看本轮临时 Webapp，但不参与执行或评分。

## 验收 env 文件（`--env-file` / `--acceptance-env-file`）

验收命令的 env 文件须为 0600，具体校验见命令实现。`beecodeai
credential use` 会把 credential 落成纯 `KEY=VALUE` 的 `credential.env`，可直接作为 env 文件传入
（`environment start` / `acceptance:local` 用 `--acceptance-env-file`，`doctor` / `run` /
`manual-acceptance` 用 `--env-file`）；文件型凭证的每个文件也各自落盘在 `files/` 下。密钥值不进入
日志与报告。

## 跨端 RPC 入参合同检查（D20）

人侧 `computer/*` RPC 的入参键由 Server handler 内联 zod schema 派生，共享单一来源为
[`server/tests/fixtures/computer-rpc-inputs.contract.json`](../../server/tests/fixtures/computer-rpc-inputs.contract.json)。
Server 侧 `bun run test` 通过 `server/tests/computer-rpc-input-contract.test.ts` 锁定
「schema ↔ fixture 一致」；消费端由下面的仓库级命令扫描 webapp（src / tests / scripts）与 deploy：

```bash
node deploy/check-rpc-contract.mjs            # 违规 / 非字面量请求体 / 契约漂移 -> exit 1
node deploy/check-rpc-contract.mjs --points   # 附每个已分析消费点（file:line method keys）
cd deploy/acceptance && npm run check:rpc-contract
cd deploy/acceptance && npm test              # 含 T3/T9 对抗用例
```

## L2 Provider 配置生成

L2 `beecodeai daemon verify-runtime` 不手写 Provider JSON。使用标准测试相同的单一 0600 env
模板，一次生成十一个 Runtime 的私有配置：

```bash
cd deploy/acceptance
npm run generate-provider-configs -- \
  --env-file=/secure/provider.env \
  --output-dir=/secure/runtime-provider-configs

beecodeai daemon verify-runtime \
  --runtime codex \
  --provider-config /secure/runtime-provider-configs/codex.json
```

生成器自动为 Codex、OpenCode 和 MiMo 写入固定的非敏感验收 `modelProviderId`；claude / kimicode /
qwencode / codex / opencode / codebuddy / mimocode / deepseekharness 走 env 模板中的 `dsurl_anthropic`
（可选 `dsurl_openai`）、`dskey`、`dsmodel` DeepSeek 配置，goose / pi 用标准 OpenAI 配置；
antigravity 走 `gemini_apikey`（Google AI Studio 免费 tier Gemini API Key，`gemini_apikey=` 加到同一份
验收 env 文件），固定官方地址与验收模型 `gemini-3.8-flash`。密钥值只写入 0600 配置文件，不输出到日志。

### Provider 响应慢

用例等待按产品行为预算，不按 provider 延迟放宽。provider 首包可能偶发到分钟级（例如
mimo），表现为 `comment deadline exceeded` 而不是 runtime 错误；先在 daemon session store
里看该轮最后一条输出的时间，确认是 provider 慢后再复测。`follow-up-and-tool` 需要两次模型
往返（写文件 → workfile create + 评论），慢 provider 更容易顶到 120s 的等待。必要时把 env
里的模型切到 DeepSeek（`ds*` 配置）跑同一用例，避免把 provider 抖动当成产品回归。

## 本地源码模式

要求 Node.js 26、Bun、仓库依赖，以及 PostgreSQL 18 的管理连接和受限应用连接：

```bash
set -a; source /secure/postgres.env; set +a
node deploy/acceptance/bin/beecodeai-runtime-test.mjs doctor \
  --runtime=claude \
  --env-file=/secure/provider.env

node deploy/acceptance/bin/beecodeai-runtime-test.mjs run --local \
  --runtime=claude \
  --profile=quick \
  --env-file=/secure/provider.env

# 批量：一次构建 + 一次环境 + 顺序跑完整批（日常兼容性检测走这条）
node deploy/acceptance/bin/beecodeai-runtime-test.mjs run --local \
  --runtimes=claude,codex,codebuddy \
  --profile=quick \
  --env-file=/secure/provider.env
```

`run --local` 构建并启动真实 Server、Daemon、Webapp production entry，为本轮创建独立数据库、
Daemon data root、attachment root、fixture Repo 和三个 loopback 端口。Daemon 沿用当前用户的
HOME，使 Runtime 原生状态和宿主平台 CLI 登录态与正式运行环境一致。结束后回收本轮拥有的资源，
报告保留在 `tmp/runtime-test/reports/<run-id>/runs/<batch-id>/`。

`--runtime` 与 `--runtimes` 二选一，互斥；`--runtimes` 按给定顺序串行执行，重复项和空项直接报
用法错误。批量只有一套环境：Server / Daemon / Webapp / 数据库 / fixture 仓库共享，每个引擎仍然
建自己的 Provider / Agent / 团队 / 代码库和用例上下文，所以一个引擎的用例失败不会污染下一个。
批量的结论写在 `<batch-id>/suite.json` 与 `suite.md`：每个引擎一条 `runtimeType / status /
setup / durationMs / reportJsonPath / error / aborted`，每个引擎自己的 `report.json`、`report.md`
和 `cases/` 在 `<batch-id>/<runtime>/`。CLI 打印 `Report: <suite.md>`。

退出码：全部通过 0；有引擎用例失败 1；有 `unavailable` / `invalid`（环境不可用或用法错误）3，
优先级 `invalid` > `unavailable` > `failed`。环境在 Daemon 反向隧道 `online` 之后才算就绪，
避免 verifier setup 在隧道建立前读到 `ComputerOffline`；真实离线仍按 30 秒 deadline 报错。

源码模式在启动环境前解析 revision：工作区相对 HEAD 有任何非忽略改动（含未跟踪文件；`.gitignore`
的构建产物除外）时，报告里的 `Verifier revision` 记为 `<sha>-dirty`，该报告不能作为该 commit 的
干净证据引用，需在干净工作区重跑。

全量矩阵必须串行：一个 runtime 跑完再跑下一个；不得与 L2 `verify-runtime` 或其它 verifier 并发，
避免 CPU / Provider 竞争把慢回包污染成超时。

需要让同一局域网内的 APP/浏览器连接本地环境时，可显式指定控制机 LAN 地址（或 Tailscale
MagicDNS 域名）；`--host` 不带值时自动探测（Tailscale MagicDNS 域名，域名解析不到时用
Tailscale 100.x 地址 → 默认路由的本机地址 → `127.0.0.1`）。Server 和 Daemon 都绑定 `0.0.0.0`，
Webapp 绑定该地址：

```bash
node deploy/acceptance/bin/beecodeai-runtime-test.mjs run --local \
  --host --runtime=claude --profile=full --env-file=/secure/provider.env
```

本地环境的 Server、Webapp、Daemon 输出会分别追加到本轮报告目录的 `server.log`、`webapp.log`、
`daemon.log`。环境启动并播种后会自动跑一次 **CLI 端点路由校验**：`task list` → Server、
`runtime list` / `daemon resource` → Daemon，正确端点恰好命中 1 次、错误端点 0 次；证据写到报告目录的
`cli-routing.json`。对运行中的环境也可单独重跑：

```bash
node deploy/acceptance/bin/check-cli-routing.mjs --manifest <报告目录>/environment.json
```

需要人工保留环境时，使用前台入口：

```bash
node deploy/acceptance/bin/beecodeai-runtime-test.mjs environment start
```

readiness 完成后会输出 Webapp、Server、Daemon、manifest 路径，以及一条带验收自动填充参数的 `Login:` 登录链接（打开即预填账号，点一次即可登录）；`Ctrl-C` 触发 teardown。停止环境请按输出里的 `Stop:` 行执行（`kill -INT <runner pid>`，manifest 的 `runnerPid` 同值），或向 `environment start` 进程发送 SIGINT/SIGTERM（`Ctrl-C`）；它会回收本轮 Server/Daemon/Webapp、端口与独立数据库，**不要按进程名批量 kill**（会误杀其它任务的 env）；SIGKILL 或按作业强制结束不会走清理。启动后该环境就是一个隔离的真实 Server + Daemon，也可供 `daemon/dist/cli` 等构建产物指向它做 CLI 验收。该入口与 `webapp npm run acceptance:local` 一样默认播种示例数据（Provider / Agent / 团队 / 代码库 / 凭证 / 多状态任务），可用 `--no-seed` 关闭、用 `--acceptance-env-file` 传入真实密钥。机器驱动的 `--defer-computer` 模式（`run-real-environment-e2e.mjs` 使用）不输出 `Login:` 行，避免口令进入 `environment.log`；它在 setup 交回 Computer ID、Daemon 就绪后照常播种，播种用的是传入的 `--acceptance-env-file`（缺 `dsurl_*` 等键会直接失败）。交接有 30 秒窗口：marker 输出后需在 30 秒内从 stdin 交回一个已存在的 Computer ID（`<id>\n` 并关闭 stdin），超时报 `Deferred Computer ID deadline exceeded` 并拆环境。要在「电脑已注册、接入器从未连上」的错误态下取证，就用这个窗口：注册电脑后立即采集。

独立起第二个 daemon（例如给桌面 GUI harness 指定独立数据根）时，先显式清除继承的
`BEECODEAI_DIR` / `BEECODEAI_SESSION_CONTEXT`（只设 `BEECODEAI_ENV`），启动后核对
`daemon.runtime.json` 落在预期数据根；不要把测试 daemon 指到 `~/.beecodeai-<在用代号>`。

需要真实密钥并额外输出 Claude Runtime availability 的人工验收入口（与上面共享同一播种实现）：

```bash
node deploy/acceptance/bin/manual-acceptance.mjs --env-file=/secure/acceptance.env
```

`--env-file` 必填（相对路径会被拒绝）。`--host` 可指定对外的访问地址，不带值时自动探测（Tailscale MagicDNS 域名，域名解析不到时用 Tailscale 100.x 地址 → 默认路由的本机地址 → `127.0.0.1`），默认 `127.0.0.1`；传非回环地址时 Server / Daemon 监听 `0.0.0.0`、Webapp 绑定该地址，输出 JSON 的 `webappUrl` 使用该地址，便于给别人一台可达的验收环境。

## 正式制品模式

`node deploy/build-all.mjs --deployment acceptance` 在 `dist/acceptance/` 输出：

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
  --env-file=/secure/provider.env \
  --human-env-file=/controller/run/human.env

./bin/beecodeai-runtime-test.mjs verify \
  --manifest=/controller/run/target.json \
  --runtime=claude \
  --profile=full \
  --env-file=/secure/provider.env \
  --human-env-file=/controller/run/human.env
```

`doctor` 接受目标上已注册且可安装的 Runtime；`verify` 通过正式
`computer/runtimeInstall` API 发起安装，并等待 `runtimeInfo` 收敛为 available 后开始考卷。

`formal-target` manifest 必须绑定 target、Computer、平台/架构、Server URL、控制机报告目录、目标
fixture Repo 路径，以及同一轮 Server、Daemon、Verifier 的制品 SHA。Provider credential 只留在
控制机；Human 登录凭据由部署控制器为本轮已 Bootstrap 的验收账号写入独立 0600 `human.env`，
只包含 `BEECODEAI_ACCEPTANCE_HUMAN_ACCOUNT/PASSWORD`，doctor/verify 完成后删除。两个凭据文件不得
合并或复制，Session token 只保留在 Verifier 进程内存；日志、manifest、evidence 和报告不得包含
password、token、Provider key、Base URL 或 Model 值。本地交互入口 `acceptance:local` / `environment start`
的 `Login:` 输出会包含验收账号口令，只到操作者终端；`--defer-computer` 模式不输出该行，因此
`environment.log` 等持久化输出不含口令。

manifest 由同一次 `build-all` 的 dist 事实自动生成，不手写 buildId 或 SHA：

```bash
./bin/generate-target-manifest.mjs --dist=/controller/dist \
  --server-artifacts=/controller/build/server-artifacts/<buildId> \
  --target-id=macbook-1 --server-url=https://server.example \
  --report-root=/controller/reports/run-1 \
  --fixture-repo-root=/Users/tester/fixture/run-1 \
  --computer-id=42 --platform=macos --architecture=arm64 \
  --output=/controller/run/target.json
```

生产部署不得开启 acceptance 环境；部署完成后使用同一 bundle 的 `doctor`，再以 `--profile=quick`
运行前四题。`full` 仅用于隔离的 acceptance 环境。

## 固定考卷

- `kickoff`：新 Task 首次 @Agent 后，回复包含题目给出的随机数字。
- `follow-up-and-tool`：第一轮验证正常回复；第二轮创建指定相对路径文件并交付唯一 Workfile 引用，Verifier 经 Server 下载并检查文件包含指定数字。
- `interrupt-and-continue`：Agent 记住数字并执行 `sleep 8`；活跃 turn 在模型生成中被中断（`turn_running` 即中断），断言 canonical aborted 终态、durable `interrupted` turn-ended、同一 Session 可回忆数字。本用例只覆盖「生成中中断」。
- `close-and-resume`：Agent 记住数字；Session 确实关闭并重新激活后复用同一 Session，且能回忆关闭前的数字。
- `interrupt-during-tool`（**仅 `run --local`，POSIX 控制机**）：Agent 记住数字并运行 `sleep 60`；Verifier 用本机进程探针确认 `sleep 60` 子进程真实启动后才中断，断言工具进程 12s 内停止、中断终态后连续 2s 静默且无该轮继续输出（被中断工具的 tool_use/tool_result 收尾允许）、canonical aborted 终态、durable `interrupted` turn-ended，随后同一 Session 回忆数字，并再执行一次 `sleep 2 && echo recovery-<数字>` 确认工具链路未被回收破坏。窗口 B 依赖 Verifier 与 Daemon 同机的进程通道（POSIX `ps`），`formal-target` 与 Windows 控制机不运行（报告用 `excludedScenarios` 明确标记）；POSIX 目标平台的「工具运行中取消」由 L2 `verify-runtime` 的 interrupt 场景覆盖（题面 `sleep 60` + 停止预算 12s，进程级验证），但 **L2 不覆盖「无迟到输出」——该断言仅在 local 窗口 B 执行，formal-target 无覆盖**；**codex 的进程级回收由 Daemon 在 POSIX 执行（以 codex.js wrapper 为根，保留命令行匹配原生 app-server 的后代，其余工具后代逐 pid 回收；一个都没匹配到时不盲目保留、清理全部后代并告警），Windows 上 Daemon 不执行该回收（`interruptDescendantProcesses` 在 win32 直接返回），因此 Windows 目标平台 codex 的「工具运行中取消」无进程级证据**。app-server 自己的长生命周期子进程（MCP / code-mode host）也会被一并清掉；当前验收环境没有这类进程，工具链路自愈由上面的 recovery 断言覆盖。
- `worker-crash-recovery`：Agent 先在完成轮次中记住数字，再执行独立的 `sleep 8`；Verifier 后台终止 current Worker，恢复后同一 Session 能回忆该数字。
- `daemon-crash-and-resume`：Agent 先在完成轮次中记住数字，再执行独立的 `sleep 8`；Verifier 后台终止 Daemon，Computer 换代恢复后同一 Session 能回忆该数字。
- `daemon-crash-continuation`：Agent 先在完成轮次中记住数字，再发起 `sleep 8` 的活跃轮次；Verifier 以崩溃方式重启 Daemon，新实例恢复后不再投递新消息，被中断的 turn 自动续跑并回忆该数字。
- `daemon-graceful-continuation`：同 `daemon-crash-continuation`，但以优雅停机方式重启 Daemon（与 SIGTERM/systemctl restart 相同的 drain 路径），验证被中断的 turn 自动续跑并回忆该数字。两种重启都记录并断言 Daemon 从发起重启到新实例可用的 `daemonUnavailableMs < 10s`；续跑耗时 `continuationMs` 只记录，不把模型慢算到 Daemon 头上。

`quick` 运行前四题（首轮 / 跟随+工具 / 中断 / 关闭并恢复）；`full` 在 `formal-target` 运行八题，在 `run --local`（POSIX 控制机）额外运行 `interrupt-during-tool`（共九题）。每题使用 `1000`–`9999` 的随机数字；需要回忆的后续
轮次不会再次给出答案。回复只检查是否包含正确数字，不要求固定业务前缀；文件题仍要求恰好一个
canonical Workfile 引用（同一引用在评论里重复出现按一个计，多个不同引用仍失败）。
同一题对所有 Runtime 使用相同的 Runtime-neutral 题面。一次运行只允许
一个 target、一个 Computer 和一个 profile，不跨 SHA、制品或考卷拼接结果。

### 考卷变更约定

- **删/放宽验收断言或场景时，必须在 PR 写明「失去的产品行为覆盖 + 由谁接手」**，否则不合并。
  继续接受多个 `terminal_reason` 的终态断言，还要确认被测路径真的到达目标子状态（例如工具子进程
  确实启动过），不能只看用例是否通过——过宽的断言会让「没测到」在结果上不可见。
- 改/删既有的 Runtime 特例或行为性断言前，先查 Git 历史与相关任务记录，确认它为什么存在；
  查不到就当它是过去的回归条件，谨慎处置（死代码类清理不适用）。
- `run --local` **失败或超时时会强制保留现场**（daemon session store 含 `-wal`、数据库），并把保留
  路径打印到 stderr，供事后诊断；成功时照常清理。不再依赖人「记得在 run 存活期快照」。

## 报告与判分

Verifier 使用四种互斥结果：`passed`、`failed`、`unavailable`、`invalid`。只有题目 Task 已创建且
首条 prompt 已成功提交后，Runtime 启动、readiness、题目断言和清理等普通失败才记为
`failed`；Runtime readiness 是否已经完成只作为诊断事实，不改变默认归因。平台或制品事实矛盾、
Runtime inventory 持续无法读取、精确故障 ownership 不可用、Daemon 注册代次永久不收敛等封闭的
验收框架问题分别记为 `unavailable` 或 `invalid`，不计入 Runtime failed，但整份报告不可作为正式
full 结论。

Server→Daemon 单次请求共享 30 秒默认预算；Verifier 只对 `computer/runtimeInfo` 的
`OutcomeUnknown` 在 45 秒内重读。Daemon crash 场景只在成功终止已记录旧 instance 后，对结构化
`DaemonInstanceMismatch` 校验 `actualInstanceId` 仍是该旧 instance、`expectedInstanceId` 是非空新
instance，随后等待现有注册自愈；其他错误立即失败。

JSON/Markdown 报告分别列出四态 summary、setup 状态以及每题的 `promptSubmitted`、
`runtimeControlEntered` 诊断字段。全通过退出 0，Runtime failed 退出 1，unavailable/invalid 退出 3。
