# 编程引擎升级兼容性 SOP

> 这是本机制的**唯一真源**。重复任务描述只写「按这份 SOP 执行」，命令、判据、报告格式、
> 修复分派全部在这里维护；改流程只改这份文档。

## 1. 解决什么问题

我们内置的 11 个编程引擎发版由对方决定，破坏性变更散落在各个版本里。适配层（adapter、
扩展、launch patch、会话转换、安装 catalog）会因此**静默**失效：

| 真实案例 | 现象 | 为什么单层测试会漏 |
|---|---|---|
| DSH 0.3.0-rc.1 | PTC 没生效，模型直接看到 23 个原生工具 | 单测 133/133、L2 6/6 全过，只有「工具列表必须只有 `run_code`」的专项断言能抓到 |
| MiMo 0.1.18 | 同一个工具调用被投递 3 次，界面出现重复工具卡片 | 单测 62/62 全过，L2 的工具题才失败 |
| Pi 1.10.0 | Windows 上每条 bash 都 exit 127 | 只在 Linux 跑 L2 全过；更新日志里 1.8.0 的 Windows 命令传递变更没被识别 |
| DSH 0.2.3-alpha.4 起 | 把新引擎装进产品正在用的前缀，旧宿主与新 bootstrap 协议不一致，**运行中的会话工具通道当场失效** | 安装本身不报错；只有「装完立刻用」才会暴露 |

所以检测必须两层：**自动跑我们的测试用例**（单测 / L2 / 专项断言）+ **人工逐版本看更新日志并核实**。

## 2. 职责边界

| 角色 | 做什么 | 不做什么 |
|---|---|---|
| 每日检测任务 | 探版本 → 隔离安装 → 三层测试 → 逐版本看日志 → 风险表 → 核实 → 写报告 → 给有问题的引擎开独立修复任务 | 不改代码、不提 PR、不合并 |
| 独立修复任务（每引擎一个） | 复现 → 定位引入版本 → 修版本门/适配补丁 → 回归断言 → PR | 不重复检测别的引擎 |

## 3. 一句话流程

```mermaid
flowchart TD
  A[读上一实例 state.json + report.json] --> B[准备 provider / PG 凭证]
  B --> C[新建隔离 HOME]
  C --> D[探最新版本（不安装）]
  D --> E{安装版本相同<br/>上次通过且已审阅<br/>无待核实/未关任务?}
  E -- 是 --> F[skipped]
  E -- 否 --> G[装进隔离 HOME + 读 --version]
  G --> H[单测]
  H --> I[一次批量 L2：一套环境顺序跑完整批]
  I --> J[专项断言（DSH PTC）]
  J --> K[逐版本看更新日志 + 风险表]
  K --> L{有风险?}
  L -- 是 --> M[对应平台/定向用例核实]
  L -- 否 --> N[写 report/state + 发任务评论]
  M --> N
  N --> O{有引擎失败?}
  O -- 是 --> P[分引擎开独立修复任务]
  O -- 否 --> Q[删除隔离 HOME，结束]
  P --> Q
```

## 4. 步骤

### 4.1 定位上一实例

重复任务描述是固定的，**不能**把日期或上一实例 ID 写进描述。实例启动时自己定位：

```bash
beecodeai task latest-recurring-instance --id <本任务ID>
```

拿到最新实例后，从事件末尾往前读，找到**最近一条呈报或验收评论**（`briefing: true`，或
`workflowAction` 为 `proposal` / `acceptance`），下载它带的 `state.json` / `report.json` 附件：

```bash
beecodeai task events --id <上一实例ID> --max-tokens 4000
beecodeai attachment download --ref 'mention://attachment/<id>.json' --output ./tmp/state.json
```

报告之后还可能有自审、确认、跟进等普通评论；**不要只看最后一条评论**，也不要限定评论怎么发。
`--max-tokens` 没覆盖到目标评论时，按 `--from-id` / `--to-id` 继续往前拉。

**读不到、解析失败、没有附件 → 全量重测**，不要猜。

### 4.2 准备凭证

```bash
# provider（L2 需要）：返回一个纯 KEY=VALUE 文件路径
beecodeai credential use --id 1

# PostgreSQL（L2 启动本地服务需要）
beecodeai credential use --id 10
set -a && . <PG env 文件路径> && set +a
```

任务上没有 provider 凭证时**不要硬跑**：直接按第 7 节报告「缺少凭证」，这是环境阻塞，不是引擎不兼容。
日志、报告、评论里**不得出现** key、Base URL、Model 值。

### 4.3 隔离 HOME（硬要求）

每次运行必须有**自己的 HOME**：

- 缺省由脚本 `mkdtemp` 新建，结束自动删除；需要保留现场时加 `--keep-home` 或显式 `--home=<abs>`。
- 安装、读版本、L2 全部用这个 HOME；产品前缀 `~/.local` **一个字节都不碰**。
- 不要把隔离 HOME 指到用户真实 HOME，也不要在共享前缀上装/升/降级引擎做实验。

原因不是洁癖：把新引擎装进正在运行的产品前缀，旧宿主进程还在内存里，新 PTC worker 却从磁盘拉
新版 bootstrap，协议不一致会让**运行中的会话工具通道立刻失效**（见第 8 节事故档案）。

### 4.4 探版本（不安装）

版本来源只有一个：`daemon/src/runtime/engine-install-catalog.js`（包名、registry、dist-tag、
固定版本）。脚本通过 `engine-compat-support.mjs` 调 `resolveLatestEngineVersion`，与安装器共用
同一份判定。

**版本没变就不安装**——每天付一次安装成本没有意义。这里只回答 registry 的最新版；用户实际
会装到哪个版本由 4.5 的 `--version` 决定，增量基准用后者，不用探测值。

### 4.5 安装并读真实版本

- 安装命令同样来自 catalog（`installCommandFor`），落到隔离 HOME 下的 `.local`。
- **npm 类引擎可以钉版本；脚本类引擎（kimi / mimo / qwen 的 curl 安装器）不接受版本参数**，
  传了会让整轮崩在第一个脚本类引擎上。脚本按 catalog 的 `kind` 区分。
- 装完必须读 `<引擎> --version` 的真实输出，不能相信安装参数。脚本类安装器会把可执行文件放到
  自己的目录（如 `~/.kimi-code/bin`、`~/.mimocode/bin`），按隔离 HOME 内查找。
- 单个引擎安装失败只记该引擎 `failed`，其他引擎继续跑；整轮必须有报告。

### 4.6 增量判定

跳过条件（**全部**满足）：

1. 上次**实际安装版本**（`installedVersion`）与本轮 registry 探测版本相同；
2. 上次测试通过（`status: passed` 或 `skipped`，不是 `unavailable` / `pending`）；
3. 更新日志已审阅到该版本（`reviewedTo`）；
4. 没有未完成的核实项（`pendingVerifications`）；
5. 上次开的修复任务已关闭（`fixTaskIds`）。

不跳过：上一实例有失败项、有「未覆盖」的核实项、修复任务未关、状态缺失、`--force`、
**安装版本与探测版本不一致**（脚本类安装器可能装到比 registry 更新的版本，如 qwen），
以及旧 state 没有 `installedVersion`（全量重测一次，不能拿 registry 值当基准）。

**daemon 代码变了不重测**：代码回归由 CI 的单测与 L2 兜底；怀疑适配层有问题时手动 `--force`。

### 4.7 三层测试

| 层 | 命令 | 证明什么 |
|---|---|---|
| 单测 | `bunx --bun vitest run tests/runtime/<dir>`（cwd=`daemon`） | 适配层内部逻辑没退化 |
| L2 | `beecodeai-runtime-test run --local --runtimes=<id,id,...> --profile=quick` | 端到端跑真实环境；quick 4 题、full 8/9 题 |
| 专项 | DSH: `bun daemon/scripts/verify-deepseekharness-latest.ts` | 引擎特有的静默失效（如 PTC 工具模式） |

**L2 是整批一次调用**：安装与单测先逐引擎做完（安装串行，单测按 `--concurrency`），然后把本轮要测的
引擎一次性交给批量命令——**一次构建三端产物、一次启动真实环境、按顺序跑完整批**。安装与 L2 不重叠
（daemon 发现引擎缺失时会自己往隔离前缀装）。不要把这批引擎拆成多次 `run --local` 并发或连跑：
每次调用都会重新构建、各起一套环境、抢同一组端口，只会更慢。

批量命令对每个引擎仍然建自己的 Provider / Agent / 团队 / 代码库和用例上下文，共享的只有环境本身；
结论写在 `runs/<batch-id>/suite.json`，每个引擎自己的 `report.json` / `report.md` 在
`runs/<batch-id>/<runtime>/`。

**环境短路在批量命令里**：某个引擎 setup 失败（`unavailable / invalid`）时，批量命令中止，剩余引擎
在 suite 里记 `aborted` + `unavailable` 并写明原因；环境进程意外退出时 suite 标 `environmentFailed`。
脚本不再逐引擎各付一次产品构建，环境是共享的，重复失败不会变成引擎结论；下一轮会重新试。

**环境就绪**：批量命令在 Daemon 反向隧道 `online` 之后才交卷，不会让 setup 在隧道建立前读到
`runtimeInfo` 的 503 `ComputerOffline`。

**版本一致性**：L2 报告里的 `target.runtimeVersion`（verifier 从 daemon runtime-info 取）必须等于
**本轮实际安装版本**（`installedVersion`；没有安装时退回探测值）。不一致说明这轮测的不是本轮装的版本，
**不许算通过**，报告写 `versionMismatch`。

脚本读的是同目录的 `suite.json`：CLI 只打印 `Report: <suite.md>`，脚本把扩展名换成 `.json` 后解析，
再按 `runtimeType` 把每个条目映射回单引擎 `l2` 记录；读不到 JSON 就按「没有报告」处理，
不看 markdown、不猜字段。

**失败分类**：

- L2 用例失败（`status: failed`）→ 引擎不兼容。
- L2 `status: unavailable / invalid`、退出码 3、setup 阶段失败 → **环境不可用**，不是引擎问题，
  不要据此开修复任务；报告里写清原因。
- 探版本模式（`--skip-tests`）是 `probed`，**不是通过**：退出码 `1`，报告结论写「本轮仅探测，未验证」，
  并且不写 `state.json`（不能覆盖上一轮的真实结论）。

### 4.8 逐版本更新日志审阅

- 范围是「上次检测版本 → 最新版」之间的**每一个版本**，不是只看最新一版。版本列表从 registry
  的发布时间或官方版本接口取。
- 来源：引擎自带的升级指南、GitHub Releases / CHANGELOG、官方公告。报告里附地址。
  - **DSH 把升级指南打包在安装产物里**：`<隔离 HOME>/.local/lib/node_modules/@deepseek-ai/dsh/docs/upgrade-guide/`。
    先读 `README.md` 的索引，再读涉及接入面的条目——它比 Release Notes 更准确。
    索引里 `v<T>` 一节讲的是「从 vT 升到**下一版**」，vT 是升级前的版本：升级到 0.3.0-rc.2
    要读 `v0.3.0-rc.1` 那一节，不要读 `v0.3.0-rc.2`（那是 rc.2 升下一版的说明）。
- 每个新版本一行风险表：

  | 版本 | 变更 | 是否触及接入面 | 核实方式 | 结论/证据 |
  |---|---|---|---|---|

- **接入面固定清单**：CLI 参数、RPC/事件格式、会话与恢复文件、扩展 API、配置字段、
  Node/依赖要求、平台差异（Windows/macOS/Android）。

### 4.9 风险核实与人工结论

- **平台关键词强制清单**：变更里命中 `windows / .exe / shell / spawn / child_process /
  路径分隔符 / 编码 / env 传参` 任一项，**必须**上对应平台（Windows / macOS / Android 真机）验证，
  不能只在风险表里打勾。
- 协议相关：跑 L2 或定向用例。
- 核实不了的写「未覆盖」，本轮**不算通过**；连续 3 轮未覆盖，报告置顶升级给负责人。
- 人工结论通过 `--notes=<path>` 落进报告与状态：

  ```json
  {
    "mimocode": {
      "risks": ["0.1.18 重复投递 tool part（已修）"],
      "pendingVerifications": ["Windows 未实测"],
      "fixTaskIds": [45801]
    }
  }
  ```

  `risks` / `pendingVerifications` / `fixTaskIds` 不给就沿用上一实例（不会自动清空）；显式给 `[]` 才清空。
  `report.md` 的「风险与核实」小节会列出每个引擎的风险与未覆盖项，作为每天要看的决策材料。

### 4.10 报告与状态

产出报告与状态，作为**当前任务评论的附件**发出（只有 `probed` 的轮次没有 state.json）：

| 文件 | 内容 |
|---|---|
| `report.json` | 运行元信息（北京时间、隔离 HOME、daemon SHA）+ 每引擎一条：`latestVersion / installedVersion / action / status / unitTests / l2 / probe / versionMismatch / risks / pendingVerifications / fixTaskIds` |
| `report.md` | 评论摘要（版本、三层结果、**风险与核实**、需要修复、环境不可用、未覆盖项、已开修复任务） |
| `state.json` | 下一轮输入（每引擎 `version` = registry 探测值、`installedVersion` = 实际安装版本（增量基准）、结论、上次真实测试时间与平台、已审阅版本、未完成核实项与轮次、已开修复任务 ID、风险表） |

引擎结论只有这几种：`passed / failed / pending / unavailable / probed / skipped`。
`failed` 才开修复任务；`unavailable` 先修环境。

跳过轮次不是「本轮验证通过」：`skipped` 沿用上次结论，报告写「本轮全部跳过」；但跳过时
`--reviewed` / `--notes` 仍要写回 state，有 `pendingVerifications` 时状态必须是 `pending`。

报告和日志**不得包含** provider key、Base URL、Model 值。

### 4.11 开独立修复任务

- 一个引擎一个**独立任务**（不挂父任务），任务里列该引擎本轮全部问题。
- 标题：`<引擎> <版本> 兼容性修复：<一句话>`。
- 描述带：现象、复现命令、失败断言原文、报告/日志附件引用（`mention://` 链接）、期望、
  验收判据、本 SOP 路径。
- **去重**：`--external-source-key=engine-compat:<engine>:<version>:<问题指纹>`，同一问题
  重复调用返回原任务。
- 分配：当前 Agent 自己的分身做执行者。
- 优先级：功能静默失效（PTC 不生效）> 会话可见错误（重复工具卡片）> 其他。

## 5. 判据与红线

- 不得把「未覆盖」写成通过；`probed`、`skipped`、`unavailable` 都不是「本轮已验证」。
- **不得写入产品前缀**（`~/.local`、`~/.dsh` 等）；检测只在隔离 HOME 里装、跑、删。
- 不得在会话运行期间升级共享前缀里的引擎（产品侧同样适用，见第 8 节事故档案）。
- 不得改动用户机器上已安装的引擎做实验。
- 不得自动合并 PR。
- 单测全绿不等于兼容：DSH 0.3 和 MiMo 0.1.18 都是 857 项单测全过、问题依然存在。
- 任何非 0 退出都必须发评论，写清崩在哪个阶段、原始 stderr 摘要——不允许静默失败。
- 自己审自己时，审查必须对照原始日志文件，不接受只有结论。

## 6. 命令

```bash
# 全量检测（首次 / 状态丢失）：隔离 HOME 由脚本新建，结束删除
bun deploy/engine-compat/run.mjs --env-file=<验收 env 绝对路径>

# 增量检测（先用 latest-recurring-instance 找到上一实例并下载 state.json）
bun deploy/engine-compat/run.mjs --env-file=<abs> --state=./tmp/engine-compat/state.json

# 人工核实结论（更新日志、未覆盖项、已开修复任务）
bun deploy/engine-compat/run.mjs --env-file=<abs> --state=... --notes=./tmp/engine-compat/notes.json

# 只测指定引擎 / 强制重测 / 只探版本（probed，不算通过）
bun deploy/engine-compat/run.mjs --env-file=<abs> --engines=deepseekharness,mimocode
bun deploy/engine-compat/run.mjs --env-file=<abs> --force
bun deploy/engine-compat/run.mjs --env-file=<abs> --skip-tests

# 调试：保留隔离 HOME 看装了什么
bun deploy/engine-compat/run.mjs --env-file=<abs> --keep-home --engines=deepseekharness
```

退出码：`0` 全通过（含 skipped）/ `1` 有失败、环境不可用、仅探测（probed）或未完成核实 / `2` 用法或环境错误。

## 7. 常见故障

| 现象 | 处理 |
|---|---|
| 缺 provider 凭证 | 按 4.2 取 env；任务上没有就发评论说明阻塞，不硬跑 |
| 安装失败 | 保留 `--report-dir` 里的 stderr 尾部；确认 registry 可达（Goose 走腾讯云 npm） |
| `--version` 读不到 | 到隔离 HOME 里找可执行文件（脚本类安装器不在 `.local/bin`）；不要回退到产品前缀 |
| L2 环境起不来 | 看 `l2.setupStatus` / `l2.failure`；环境类失败与引擎无关，不要当不兼容 |
| provider 超时 | 同版本重跑一次；两次结果不一致标 `flaky`，与上次通过的报告对照 |
| 状态附件缺失 | 全量重测，不猜 |
| 脚本自身崩溃 | 退出码 2，必须在任务里发评论说明阶段与 stderr 摘要 |

## 8. 反例档案

- **DSH 0.3.0-rc.1**：0.3 把工具执行器插件行从 `tool-executor-*` 改名为 `tool-registry-*`。
  launch patch 按 id 匹配 base profile，旧 id 被**静默忽略**——PTC 没挂上，模型直接看到 23 个
  原生工具。单测与 L2 全过，只有专项断言能抓到。修复：版本门（`>= 0.2.3-alpha.3` 用新 id）。
- **DSH PTC bootstrap 协议 5 → 6**（v0.2.3-alpha.4）：把 0.3.0-rc.1 装进产品前缀后，仍在运行的
  旧宿主（0.2.2）期望协议 5，新 worker 从磁盘拉起声明协议 6 的 bootstrap，宿主拒绝，报
  `bootstrap protocol mismatch; upgrade launch.bootstrapPath with the host`，工具通道持续不可用。
  **教训**：升级共享前缀必须发生在没有会话运行时；检测一律用隔离 HOME。
- **MiMo 0.1.18**：`message.part.updated` 是 upsert 语义，同一个 completed 的 tool part 被
  连投 3 次，转换层落库 3 组同 id 消息，L2 的「每个 tool_use 恰好一条成功 tool_result」失败，
  界面是重复工具卡片。修复：按 part 身份去重（raw 仍全量保留）。
- **Pi 1.10.0**：1.8.0 起 Windows 的 bash 改用 `PI_BASH_COMMAND` 环境变量传命令，我们的扩展
  仍拼 argv，导致 Windows 上每条 bash exit 127。**漏点原因**：只在 Linux 跑 L2、没逐版本读
  日志、没做平台核实——这三步现在是硬判据。
