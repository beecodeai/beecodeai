# 编程引擎升级兼容性 SOP

> 这是本机制的**唯一真源**。重复任务描述只写「按这份 SOP 执行」，命令、判据、报告格式、
> 修复分派全部在这里维护；改流程只改这份文档。

## 1. 解决什么问题

我们内置的 10 个编程引擎发版由对方决定，破坏性变更散落在各个版本里。适配层（adapter、
扩展、launch patch、会话转换、安装 catalog）会因此**静默**失效：

| 真实案例 | 现象 | 为什么单层测试会漏 |
|---|---|---|
| DSH 0.3.0-rc.1 | PTC 没生效，模型直接看到 23 个原生工具 | 单测 133/133、L2 6/6 全过，只有「工具列表必须只有 `run_code`」的专项断言能抓到 |
| MiMo 0.1.18 | 同一个工具调用被投递 3 次，界面出现重复工具卡片 | 单测 62/62 全过，L2 的工具题才失败 |
| Pi 1.10.0 | Windows 上每条 bash 都 exit 127 | 只在 Linux 跑 L2 全过；更新日志里 1.8.0 的 Windows 命令传递变更没被识别 |

所以检测必须两层：**自动跑我们的测试用例**（单测 / L2 / 专项断言）+ **人工逐版本看更新日志并核实**。

## 2. 职责边界

| 角色 | 做什么 | 不做什么 |
|---|---|---|
| 每日检测任务 | 探版本 → 装 → 跑三层测试 → 逐版本看日志 → 风险表 → 核实 → 写报告 → 给有问题的引擎开独立修复任务 | 不改代码、不提 PR、不合并 |
| 独立修复任务（每引擎一个） | 复现 → 定位引入版本 → 修版本门/适配补丁 → 回归断言 → PR | 不重复检测别的引擎 |

## 3. 一句话流程

```mermaid
flowchart TD
  A[读上一实例 state.json] --> B[探最新版本（不安装）]
  B --> C{版本与上次相同<br/>且已审阅通过?}
  C -- 是 --> D[skipped]
  C -- 否 --> E[安装最新版 + 读 --version]
  E --> F[单测]
  F --> G[L2 六题]
  G --> H[专项断言（DSH PTC）]
  H --> I[逐版本看更新日志 + 风险表]
  I --> J{有风险?}
  J -- 是 --> K[对应平台/定向用例核实]
  J -- 否 --> L[报告 + 更新状态]
  K --> L
  L --> M{有引擎失败?}
  M -- 是 --> N[分引擎开独立修复任务]
  M -- 否 --> O[结束]
```

## 4. 步骤

### 4.1 定位上一实例

重复任务描述是固定的，**不能**把日期或上一实例 ID 写进描述。实例启动时自己定位：

```bash
beecodeai task latest-recurring-instance --id <本任务ID>
```

拿到最新实例后读它的事件，下载最近一条评论里的 `state.json` / `report.json` 附件：

```bash
beecodeai task events --id <上一实例ID> --max-tokens 4000
beecodeai attachment download --ref 'mention://attachment/<id>.json' --output ./tmp/state.json
```

**读不到、解析失败、没有附件 → 全量重测**，不要猜。

### 4.2 探版本（不安装）

版本来源只有一个：`daemon/src/runtime/engine-install-catalog.js`（包名、registry、dist-tag、
固定版本）。脚本通过 `resolveLatestEngineVersion` 共用安装器的同一份判定。

**版本没变就不安装**——每天付一次安装成本没有意义。

### 4.3 安装并读真实版本

安装命令同样来自 catalog（`installCommandFor`），落到 `$HOME/.local`。装完必须读
`<引擎> --version` 的真实输出，不能相信安装参数。

### 4.4 增量判定

跳过条件（**全部**满足）：

1. 版本与上次相同；
2. 上次测试通过；
3. 更新日志已审阅到该版本（`reviewedTo`）；
4. 没有未完成的核实项。

不跳过：上一实例有失败项、有「未覆盖」的核实项、状态缺失、`--force`。

**daemon 代码变了不重测**：代码回归由 CI 的单测与 L2 兜底；怀疑适配层有问题时手动 `--force`。

### 4.5 三层测试

| 层 | 命令 | 证明什么 |
|---|---|---|
| 单测 | `bunx --bun vitest run tests/runtime/<dir>`（cwd=`daemon`） | 适配层内部逻辑没退化 |
| L2 | `beecodeai-runtime-test run --local --runtime=<id> --profile=quick` | 端到端六题：首轮/工具/注入/中断/恢复/关闭 |
| 专项 | DSH: `bun daemon/scripts/verify-deepseekharness-latest.ts` | 引擎特有的静默失效（如 PTC 工具模式） |

**版本一致性**：L2 报告里的 `target.runtimeVersion` 必须等于探测到的最新版。不一致说明这轮
测的不是最新版，**不许算通过**，报告里写 `versionMismatch`。

### 4.6 逐版本更新日志审阅

- 范围是「上次检测版本 → 最新版」之间的**每一个版本**，不是只看最新一版。版本列表从
  registry 的发布时间或官方版本接口取。
- 来源：各引擎的 GitHub Releases / CHANGELOG / 官方公告。报告里附仓库或公告地址。
- 每个新版本一行风险表：

  | 版本 | 变更 | 是否触及接入面 | 核实方式 | 结论/证据 |
  |---|---|---|---|---|

- **接入面固定清单**：CLI 参数、RPC/事件格式、会话与恢复文件、扩展 API、配置字段、
  Node/依赖要求、平台差异（Windows/macOS/Android）。

### 4.7 风险核实

- **平台关键词强制清单**：变更里命中 `windows / .exe / shell / spawn / child_process /
  路径分隔符 / 编码 / env 传参` 任一项，**必须**上对应平台（Windows / macOS / Android 真机）验证，
  不能只在风险表里打勾。
- 协议相关：跑 L2 或定向用例。
- 核实不了的写「未覆盖」，本轮**不算通过**；连续 3 轮未覆盖，报告置顶升级给负责人。

### 4.8 报告与状态

产出三份文件，作为**当前任务评论的附件**发出：

| 文件 | 内容 |
|---|---|
| `report.json` | 每引擎一条：`engine / previousVersion / latestVersion / installedVersion / action / status / unitTests / l2 / probe / risks / pendingVerifications / platform / daemonSha` |
| `report.md` | 评论摘要（版本、三层结果、风险表、未覆盖项、开了哪些修复任务） |
| `state.json` | 下一轮输入（每引擎上次测试版本、结果、时间、平台、已审阅到的版本、未完成核实项、已开的修复任务 ID） |

报告和日志**不得包含** provider key、Base URL、Model 值。

### 4.9 开独立修复任务

- 一个引擎一个**独立任务**（不挂父任务），任务里列该引擎本轮全部问题。
- 标题：`<引擎> <版本> 兼容性修复：<一句话>`。
- 描述带：现象、复现命令、失败断言原文、报告/日志附件引用（`mention://` 链接）、期望、
  验收判据、本 SOP 路径。
- **去重**：`--external-source-key=engine-compat:<engine>:<version>:<问题指纹>`，同一问题
  重复调用返回原任务。
- 分配：当前 Agent 自己的分身做执行者。
- 优先级：功能静默失效（PTC 不生效）> 会话可见错误（重复工具卡片）> 其他。

## 5. 判据与红线

- 不得把「未覆盖」写成通过。
- 不得改动用户机器上已安装的引擎做实验，不自动升级/降级（检测机除外）。
- 不得自动合并 PR。
- 单测全绿不等于兼容：DSH 0.3 和 MiMo 0.1.18 都是 857 项单测全过、问题依然存在。
- 任何非 0 退出都必须发评论，写清崩在哪个阶段、原始 stderr 摘要——不允许静默失败。
- 自己审自己时，审查必须对照原始日志文件，不接受只有结论。

## 6. 命令

```bash
# 全量检测（首次 / 状态丢失）
bun deploy/engine-compat/run.mjs --env-file=<验收 env 绝对路径>

# 增量检测（先用 latest-recurring-instance 找到上一实例并下载 state.json）
bun deploy/engine-compat/run.mjs --env-file=<abs> --state=./tmp/engine-compat/state.json

# 只测指定引擎 / 强制重测 / 只探版本
bun deploy/engine-compat/run.mjs --env-file=<abs> --engines=deepseekharness,mimocode
bun deploy/engine-compat/run.mjs --env-file=<abs> --force
bun deploy/engine-compat/run.mjs --env-file=<abs> --skip-tests

# 审阅完更新日志后推进水位（下一轮才会跳过）
bun deploy/engine-compat/run.mjs --env-file=<abs> --state=... --reviewed=claude=2.1.346,pi=1.10.0
```

L2 需要的 PostgreSQL 环境从凭证取：`set -a && . <PG env 文件> && set +a`。

退出码：`0` 全通过（含 skipped）/ `1` 有失败或未完成核实 / `2` 用法或环境错误。

## 7. 常见故障

| 现象 | 处理 |
|---|---|
| 安装失败 | 保留 `--report-dir` 里的 stderr 尾部；确认 registry 可达（Goose 走腾讯云 npm） |
| `--version` 读不到 | 检查 `$HOME/.local/bin/<command>` 是否存在；脚本引擎装到 `~/.local` |
| L2 环境起不来 | 先看 `report.json` 的 `l2.failure`；环境类失败与引擎无关，不要当不兼容 |
| provider 超时 | 同版本重跑一次；两次结果不一致标 `flaky`，与上次通过的报告对照 |
| 状态附件缺失 | 全量重测，不猜 |
| 脚本自身崩溃 | 退出码 2，必须在任务里发评论说明阶段与 stderr 摘要 |

## 8. 反例档案

- **DSH 0.3.0-rc.1**：0.3 把工具执行器插件行从 `tool-executor-*` 改名为 `tool-registry-*`。
  launch patch 按 id 匹配 base profile，旧 id 被**静默忽略**——PTC 没挂上，模型直接看到 23 个
  原生工具。单测与 L2 全过，只有专项断言能抓到。修复：版本门（`>= 0.2.3-alpha.3` 用新 id）。
- **MiMo 0.1.18**：`message.part.updated` 是 upsert 语义，同一个 completed 的 tool part 被
  连投 3 次，转换层落库 3 组同 id 消息，L2 的「每个 tool_use 恰好一条成功 tool_result」失败，
  界面是重复工具卡片。修复：按 part 身份去重（raw 仍全量保留）。
- **Pi 1.10.0**：1.8.0 起 Windows 的 bash 改用 `PI_BASH_COMMAND` 环境变量传命令，我们的扩展
  仍拼 argv，导致 Windows 上每条 bash exit 127。**漏点原因**：只在 Linux 跑 L2、没逐版本读
  日志、没做平台核实——这三步现在是硬判据。
