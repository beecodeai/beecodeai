# Agent Memory

BeeCodeAI 的长期记忆分为两种：

- **Agent Memory**：属于一个记忆池。每个 Agent 绑定一个池，多个 Agent 可以共用并共同维护同一池。
- **Repo Memory**：绑定一个代码库，由该代码库任务中的所有 Agent 共享。

Session 会话历史、临时状态和 workdir 仍只属于当前任务分身；Task 事件、评论、Git 和测试仍是完整证据源，不复制到 Memory。

## 数据模型

记忆池保存在 `memoryPools` 表：

```text
id                    自增整数
name                  Human 可见名称
merged_into_pool_id   合并后的目标池；未合并时为空
deleted_at            合并后软删除时间；未合并时为空
created_at
updated_at
```

每个 Agent 的 `memoryPoolId` 指向当前记忆池。池可以暂时没有 Agent；删除最后一个 Agent 不会删除池或池内 Memory。软删除只由合并产生，软删除池不能再绑定。

两种 Memory 共用 `memories` 表。每条记录包含：

```text
id                    自增整数
scope                 agent | repo
memory_pool_id        Agent Memory owner；Repo Memory 时为空
repo_id               Repo Memory owner；Agent Memory 时为空
name                  主张式短句；历史记录可空
content               正文
created_task_id       Agent 创建时的来源 Task，可空
created_agent_id      Repo Memory 的贡献 Agent，可空
last_used_task_id     最近一次 reinforce 的 Task，可空
used_task_count       曾实际使用该 Memory 的 Task 数
last_activated_at     容量竞争的排序依据
created_at
updated_at
deleted_at            非空表示已忘记
```

Agent scope 必须且只能有 `memory_pool_id`，Repo scope 必须且只能有 `repo_id`；数据库 CHECK 同时约束 scope 与 owner。关联数据生命周期由应用事务显式管理，不使用物理外键。

新建 Memory 的 `name` 必填，使用共享近似 token 估算器硬校验，最多 20 tokens；空或超限均明确拒绝，不截断。name 应说明“何时想起什么”，例如 `PS5.1 用 taskkill.exe /PID /T /F 回收进程树`，而不是只写主题 `Windows 部署`。程序不猜测句子是否足够主张式，该要求由写作合同、表单提示和复盘执行。name 不唯一，不触发自动去重、搜索或 `[[name]]` 链接解析。

新建或修改 Memory 的正文使用同一估算器硬校验，最多 **140 tokens**；空或超限均明确拒绝，不截断。一条记忆只放一个认知（结论 + 适用条件 + 以后怎么做 + 证据指向），细节写 repo `docs/` 或任务评论。存量超额正文由维护者显式压缩，不自动截断或迁移。

历史记录不回填或迁移 name；`name = NULL` 保持合法。Webapp 会显示“未命名 Memory #ID”，Runtime 注入则省略 name 属性。

所有 Memory 由 Agent 按维护纪律共同维护，Webapp 写入的记录同样可被 Agent 编辑或忘记（显式指定 `--pool`/`--repo` 时可跨池、跨仓库）；回收区的 `restore` 与 `purge` 仍仅限 Human。

每次强化记录保存在 `memoryReinforces` 表：

```text
memory_id             被强化的 Memory
task_id               强化发生的 Task；与 memory_id 组成主键
agent_id              执行强化的 Agent；历史记录可空
note                  本次强化的精炼用途；历史记录可空
created_at
```

`agent_id` 和 `note` 为兼容历史数据而允许为空；新的 reinforce 请求始终写入两者。

## 生命周期

记忆池生命周期只由 Human 在 Webapp 操作：

- 创建和改名。
- 创建 Agent 时新建独立池，或选择已有池；复制 Agent 默认继承源 Agent 的池。
- 存量 Agent 可换绑到其他 active 池。换绑只影响之后读取上下文的 Session，已运行 Runtime 不热更新。
- 合并 source 到 target 时，在一个事务内把 source 的全部 active/overflow/forgotten Memory 改属 target、把全部成员 Agent 换绑 target，并将 source 写入 `merged_into_pool_id` 后软删除。合并不可撤销，target 仍是独立 16K 容量，全部内容重新竞争 active/overflow。

Memory 记录生命周期：

- `add`：新增记录并刷新活跃时间，name 与 scope 必填；scope 必须显式选择 `agent` 或 `repo`，缺失直接拒绝。
- `reinforce`：记忆是写给以后的自己看的——本任务中与判断相关、被纠正时重新对上号或有实际影响的 Memory，提交一句非空 Note（cue："现场信号/新情境差异 → 触发的规则边界 → 改变的决定"，结果仅在可验证时写），刷新活跃时间并把 `used_task_count` 增加一次。Note 使用共享近似估算器硬校验，最多 24 tokens。`memoryReinforces(memoryId, taskId)` 保证每个 Task 对每条 Memory 最多一条记录。相同 Note 重试幂等返回原记录；不同 Note 或命中 Note 为空的历史记录时返回 `ObjectAlreadyExists`，不改写原记录。计数不是评分，也不参与排序。
- `edit`：可单独修改 name、替换完整正文，也可用 `--scope` 在 Agent Memory 与 Repo Memory 之间移动；移动保持 ID、计数和时间戳。修改 name 或正文会刷新活跃时间，并清空 `last_used_task_id`；历史 reinforce 明细和计数保留。
- `forget`：设置 `deleted_at`，停止排序和注入，Human 可恢复。
- `restore`：恢复记录并刷新活跃时间。
- `purge`：Human 永久删除已忘记的记录，同时删除其 reinforce 明细。

执行中遇到明确的新认知、错误认知或 Human 的“记住”要求时应立即维护。任务进入 `done` 时，workflow 事件会提示 Agent 查看 Agent Memory 与 Repo Memory 列表、reinforce 本任务实际使用的记录，并补充必要的 add/edit/forget。

## 容量、排序与 Runtime 注入

数据库存储不设上下文容量上限。当前 Agent 绑定的记忆池与当前 Repo Memory 各有独立的 **16,000 个近似 token** 容量，互不挤占。近似 token 按 UTF-8 字节数计算：空文本为 0，其他文本为 `ceil(UTF-8 bytes / 4)`。该数值是 BeeCodeAI 跨 Runtime 的稳定容量预算，不是某个模型 tokenizer 的精确结果。每条 Memory 取最近最多 10 条 `agent_id`、`note` 均有效的强化记录，按 `created_at DESC, task_id DESC` 选择；name、正文与实际渲染的 `<reinforce>` Note 合并后作为一个整体参与装箱。每个池分别执行：

1. 按 `last_activated_at DESC, id DESC` 排序。
2. 依次尝试装入；整条放不下则标为 overflow，并继续尝试后续记录。
3. 不截断单条正文或 Note。
4. active 集合按 `id ASC` 渲染，减少 reinforce 对 LLM prompt cache 前缀的影响。

Runtime 注入分为两个稳定 XML 块；某一种无 active 条目时省略该块：

```xml
<memory_scope scope="agent">
  <memory id="12" name="PS5.1 用 taskkill.exe /PID /T /F 回收进程树">
    ...
    <reinforce task="43088">查配置层级后再选择入口</reinforce>
  </memory>
</memory_scope>
<memory_scope scope="repo">
  <memory id="28">...</memory>
</memory_scope>
```

Runtime 中的 Note 渲染为 `<reinforce task="…">正文</reinforce>`，不包含 Agent ID 或时间。`usedTaskCount`、rank、status、活跃时间和容量只在维护列表中展示，不注入 Runtime。Memory 顺序和使用计数均不表示可信度或规则优先级；系统规则、当前任务指令和代码事实始终优先。

已有运行中的 Runtime 不热更新；新 Session 启动时按 Agent 当前绑定池和当前代码库读取 Effective Memory。旧 Session 不做额外的池快照、恢复或兼容处理。所有 Runtime 通过统一的首条用户提示词（`buildFirstPrompt`）消费同一份上下文；system prompt 是无变量的固定文本。

## CLI

Agent Session 中的命令自动使用当前 `BEECODEAI_AGENT_ID` 和 `BEECODEAI_TASK_ID`：

```bash
beecodeai memory list
beecodeai memory list --scope agent
beecodeai memory list --scope repo
beecodeai memory list --repo 42
beecodeai memory list --pool 7
beecodeai memory add --scope agent --name "主张式短句" --content "..."
beecodeai memory add --scope repo --name "主张式短句" --content "..."
beecodeai memory add --scope repo --repo 42 --name "主张式短句" --content "..."
beecodeai memory add --scope agent --pool 7 --name "主张式短句" --content "..."
beecodeai memory add --scope agent --name "主张式短句" --content-file ./memory.txt
beecodeai memory reinforce --id 12 --note "查配置层级后再选择入口"
beecodeai memory edit --id 12 --if-version 3 --content "完整的新正文"
beecodeai memory edit --id 12 --if-version 3 --name "修订后的主张式短句"
beecodeai memory edit --id 12 --if-version 3 --scope repo
beecodeai memory forget --id 12,27
```

无参 `list` 返回当前 Agent 绑定池的 Agent Memory 加当前任务的 Repo Memory；无 Task 上下文时只返回 Agent Memory。`--pool <id>` / `--repo <id>` 可显式指定记忆池或代码库，`add` / `edit` 同样支持显式 owner。显式维护其他 owner 不改变 Runtime 自动注入范围，新 Session 仍只注入当前绑定池与当前任务仓库的 active Memory。

`add` 的 `--name` 与 `--scope` 必填；一个命令中的多条正文共用该 name，不同 name 分开新增。`reinforce` 一次只接受一个 ID，`--note` 必填。`forget` 的多 ID 可用逗号分隔或重复 `--id`；所有值 flatten 后统一校验。`edit` 只接受一个 ID，`--if-version` 必填（取 `memory list` 返回的该条目 `version`），`--name`、`--content`、`--scope`、`--repo`、`--pool` 至少提供一个。默认输出 XML，`--json` 输出 wire 数据。Agent 的 list 不返回已忘记记录。

`edit` 采用乐观并发控制，只在 name/content/scope/owner/deletedAt 变化时 `version` +1，`reinforce` 与无改动 edit 不 +1（`forget`/`restore` 各 +1）。`ifVersion` 与当前值不匹配时返回 HTTP 409 `ObjectModified`，`data.current` 带当前持久化条目；重新 `memory list` 取最新正文后再改。同名 Memory 在同一 owner（Agent 记忆池或 Repo）内按 `lower(btrim(name))` 归一化唯一：命中已存在的 active 同名条目时，`add` 返回 HTTP 409 `ObjectAlreadyExists` 与 `data.existing`，`edit` 改名或移动进已有同名 owner 同样拒绝。检查在应用层串行化完成，不建唯一索引；存量同名不追溯，新写入被拦。边界：`restore` 与 `memoryPool/merge` 会恢复或迁移既有条目，仍可能产生同一 owner 同名，不在此防呆内。

## HTTP RPC

接口均为 `POST /api/{method}`：

| Method | 主要参数 | 权限 |
| --- | --- | --- |
| `memory/list` | actor, `scopes?`, `memoryPoolId?`, `repoId?`, `includeForgotten?` | 读 |
| `memory/add` | actor, `scope`, `memoryPoolId?`, `repoId?`, `name`, `contents[]` | Agent / Human |
| `memory/reinforce` | Agent actor, `id`, `note` | Agent |
| `memory/edit` | actor, `id`, `ifVersion`, `name?`, `content?`, `scope?`, `memoryPoolId?`, `repoId?` | Agent / Human |
| `memory/forget` | actor, `ids[]` | Agent / Human |
| `memory/restore` | Human actor, `ids[]` | Human |
| `memory/purge` | Human actor, `ids[]` | Human |
| `memoryPool/list` | Human actor | Human |
| `memoryPool/get` | Human actor, `id` | Human |
| `memoryPool/create` | Human actor, `name` | Human |
| `memoryPool/rename` | Human actor, `id`, `name` | Human |
| `memoryPool/bind` | Human actor, `agentId`, `memoryPoolId` | Human |
| `memoryPool/merge` | Human actor, `sourcePoolId`, `targetPoolId` | Human |

Agent actor 需要 `authorType=agent`、`authorId` 和写操作所需的 `authorTaskId`；Human 使用 `authorType=human`。池操作仅接受 Human actor；沿用现有产品 actor 约定，不在本机制中引入额外身份鉴权。批量请求先完整校验，任一 ID 不存在、状态错误或 owner 不匹配时整批失败。

`memory/list` 是唯一读 API，返回持久字段与派生视图：

```text
effectiveContexts: {
  agent?: { capacityTokens, usedTokens },
  repo?: { capacityTokens, usedTokens }
}
items[]: 持久字段（含 version） + { status, rank, contentTokens, reinforceNotes[] }
```

除 reinforce 外的 mutation 返回：

```text
{ affectedMemoryIds: number[] }
```

`memory/reinforce` 成功返回服务端持久化的规范记录：

```text
{
  memoryId: number,
  taskId: number,
  agentId: number,
  note: string,
  createdAt: number
}
```

相同 Note 重试返回完全相同的记录；同一 Task 对同一 Memory 改用不同 Note 时返回 HTTP 409 `ObjectAlreadyExists`，`data.existing` 带已有记录（历史数据的 `agentId`、`note` 可为 `null`）。客户端需要最新集合状态时显式重新调用 `memory/list`；Note 选择、active/overflow 和 token 占用是 Server 按池计算的集合级派生视图，客户端不得自行选择 Note 或装箱。

Memory 的可编辑事实只保存在 Server。`memory/list`、Webapp 与 `daemon/executionContext/get` 复用同一份服务端投影；executionContext 只投影当前 Agent 绑定的记忆池和当前 Repo 池的 active 集合及其已选 Note，overflow、forgotten 和使用计数不进入 Runtime 上下文。Webapp 以记忆池为 Agent Memory 的稳定页面 owner，显示池成员、容量和全部状态，并提供建池、改名、换绑与合并入口。
