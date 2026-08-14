# Agent Memory

Agent Memory 是 BeeCodeAI 持久化、由同一 Agent 的新 Session 共享的长期认知。Session 的会话历史、临时状态和 workdir 仍只属于当前任务分身；Task 事件、评论、Git 和测试仍是完整证据源，不复制到 Memory。

## 数据模型

每条 Memory 是一条原子自然语言记录：

```text
id                    自增整数
agent_id              所属 Agent
content               正文
maintained_by         human | agent
created_task_id       Agent 创建时的来源 Task，可空
last_used_task_id     最近一次 reinforce 的 Task，可空
last_activated_at     排序依据
created_at
updated_at
deleted_at            非空表示已忘记
```

`maintained_by` 由调用通道决定：Agent CLI 写入为 `agent`，Webapp 写入或编辑为 `human`。Agent 不能编辑或忘记 Human 管理的记录。

## 生命周期

- `add`：新增记录并刷新活跃时间。
- `reinforce`：本任务确实使用且有代码、测试、结果或 Human 反馈支持时，刷新活跃时间；同一 Task 重复调用为 no-op。它不是评分。
- `edit`：替换完整正文、刷新活跃时间，并清空 `last_used_task_id`；旧使用不为新正文背书。
- `forget`：设置 `deleted_at`，停止排序和注入，Human 可恢复。
- `restore`：恢复记录并刷新活跃时间。
- `purge`：Human 永久删除已忘记的记录。

执行中遇到明确的新认知、错误认知或 Human 的“记住”要求时应立即维护。任务进入 `done` 时，现有 workflow 事件会附加一次固定复盘提示，要求 Agent 查看完整列表、批量 reinforce 实际用到的记录，并补充必要的 add/edit/forget；没有变化也在任务评论中说明。

## 容量、排序与 Runtime 注入

数据库存储不设上下文容量上限。Effective Memory 的容量固定为 **8,000 个 Unicode code point**，只累计正文：

1. 当前记录按 `last_activated_at DESC, id DESC` 排序。
2. 依次尝试装入；整条放不下则标为 overflow，并继续尝试后续记录。
3. 禁止截断单条正文。
4. 选中的 active 集合按 `id ASC` 渲染，减少频繁 reinforce 对 LLM prompt cache 前缀的影响。

Runtime 注入只包含执行需要的稳定字段：

```xml
<agent_memory>
  <memory id="12" maintained_by="agent">...</memory>
</agent_memory>
```

rank、status、活跃时间和容量只在维护列表中展示。Memory 顺序不表示重要性、可信度或规则优先级；系统规则、当前任务指令和代码事实始终优先。

已有原生 Session 不热更新，新 Session 启动时读取 Agent 当时的 Effective Memory。所有 Runtime 通过统一的 `buildSystemPrompt` 路径消费同一份上下文。

## CLI

Agent Session 中的命令自动使用当前 `BEECODEAI_AGENT_ID` 和 `BEECODEAI_TASK_ID`：

```bash
beecodeai memory list
beecodeai memory add --content "..." [--content "..."]
beecodeai memory add --content-file ./memory.txt
beecodeai memory reinforce --id 12,27
beecodeai memory reinforce --id 12 --id 27
beecodeai memory edit --id 12 --content "完整的新正文"
beecodeai memory forget --id 12,27
beecodeai memory forget --id 12 --id 27
```

`reinforce` 和 `forget` 的多 ID 既可用逗号分隔，也可重复传入 `--id`，两种形式可以混合；所有值 flatten 后统一校验，重复 ID、非正整数和空项会被拒绝。`edit` 仍只接受一个 ID。默认输出 XML，`--json` 输出完整 wire 数据。Agent 的 list 不返回已忘记记录。

## HTTP RPC

接口均为 `POST /api/{method}`：

| Method | 主要参数 | 权限 |
| --- | --- | --- |
| `memory/list` | `agentId`, `includeForgotten?` | 读 |
| `memory/add` | actor, `agentId`, `contents[]` | Agent / Human |
| `memory/reinforce` | Agent actor, `agentId`, `ids[]` | Agent |
| `memory/edit` | actor, `agentId`, `id`, `content` | Agent / Human |
| `memory/forget` | actor, `agentId`, `ids[]` | Agent / Human |
| `memory/restore` | Human actor, `agentId`, `ids[]` | Human |
| `memory/purge` | Human actor, `agentId`, `ids[]` | Human |

Agent actor 需要 `authorType=agent`、`authorId` 和 `authorTaskId`；Human 只需 `authorType=human`。批量请求先完整校验，任一 ID 不存在、状态错误或越权时整批失败。

`list` 返回完整 `AgentMemoryState`：

```text
effectiveContext: { capacityChars, usedChars }
items[]: 持久字段 + { status, rank, contentChars }
```

写接口在同一事务读取点返回完整的新状态，并增加 `affectedMemoryIds`。active/overflow 是依赖全体记录排序和容量竞争的集合级派生视图，不持久化；客户端应整体替换本地状态，`affectedMemoryIds` 只用于高亮本次直接操作的记录，不是增量真相。

Memory 的可编辑事实只保存在 Server。`daemon/executionContext/get` 使用同一容量算法，只把 active 集合按 Memory ID 稳定排序后投影为 canonical `memories`；overflow 与 forgotten 不进入 Runtime，空数组合法。

## Webapp

Agent 详情页的 Memory 入口打开 `/agents/:id/memories`。页面展示：

- 有效上下文字符数、已注入和未注入数量；
- 当前记录的 rank、`已注入 / 未注入` 状态、`Human 管理 / Agent 学习` 标记、最近活跃时间和来源 Task（若有）；
- Human 新增、编辑和可恢复的忘记；
- 同页折叠的“已忘记（可恢复）”，支持恢复和二次确认后的永久删除。

页面不提供搜索、筛选、分页或独立回收站。每次写入直接采用服务端返回的完整状态，避免客户端自行重算容量派生视图。
