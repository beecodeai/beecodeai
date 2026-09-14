# Agent 列表排序提案

## 结论

统一前端两个 Agent 选择/展示入口的排序规则：先按 `order` 升序（空值排在有序号之后），再按 Agent `name` 的中文本地化字典序升序；当两字段都相同时保留输入顺序，形成稳定排序。任务详情页“@智能体”Sheet 继续把当前草稿中已 @ 的 Agent 置顶，然后在每个分组内应用同一排序。

## 现状与问题

- Agent 管理页通过 `groupAgentsByComputer` 先按 Computer 名称分组，组内按 `order` 后 `id`；整体视觉顺序因此受 Computer 名称/ID 影响，无法按用户关心的序号和名称稳定展示。
- 任务详情页 Sheet 只把任务成员置顶，未把当前正文中已 @ 的 Agent 置顶；其余顺序直接沿用 API 返回顺序，可能因更新时间或 Computer 排序变化而跳动。
- Agent 的 `order` 已是 API/前端模型字段，改动仅限展示排序，不新增接口、数据库字段或状态。

## 推荐方案

1. 在 `webapp/src/services/computer-ownership.ts` 增加纯函数排序比较器（或排序函数），规则为 `order`（null/undefined 视为 Infinity）→ `name.localeCompare(..., 'zh-CN')` → 原数组索引，最后一项保证稳定。
2. Agent 管理页改为对完整 `agents` 数组做一次全局稳定排序后渲染，不再以 Computer ID/名称或更新时间决定 Agent 先后；保留每行的 Computer、Runtime、状态和更新时间文案，保留按 Computer 批量拉取 Runtime 信息。
3. @智能体 Sheet 先按优先级分区：当前已 @（`mentionedAgentIds`）→ 任务成员（未被 @）→ 其他 Agent；同一分区内使用上述 `order`+`name`+稳定索引排序。这样已 @ 的 Agent 及时出现在前面，同时仍保留现有角色按钮和成员置顶语义。

## 边界与取舍

- 不按 Computer ID、Computer 名称、`createdAt`/`updatedAt` 排序；这些字段只继续用于展示或数据加载。
- `order` 相同、名称相同的 Agent 不人为用 ID 打破平局，保持 API/store 输入顺序，避免无业务依据的次级排序。
- Sheet 的“已 @ 优先”高于“任务成员优先”；同一 Agent 同时满足两者只出现一次。
- 不修改 Server API、持久化模型、任务成员关系或 @ 解析逻辑。

## 实施与验证

- 为排序纯函数补单元测试：有序号/无序号、序号相同按名称、名称相同保持输入顺序；覆盖跨 Computer 的全局排序。
- 为 Sheet 排序补组件测试或可观测渲染测试：已 @ Agent 在最前、同区按序号/名称、角色按钮与现有成员语义不变。
- 运行 webapp formatter/lint、定向测试及 `git diff --check`；UI 改动完成后启动真实页面，在 Agent 管理页和 @ Sheet 截取目标视口截图作为验收证据。

## 记忆对照

- 遵循“布尔与枚举按语义选择”及“最小有效且因果闭合”：复用现有 `order`/`name`，不新增状态或字段。
- 遵循“UI 证据只随相关源码失效”和“请求验收前硬门槛”：送审前冻结 PR SHA，提供真实运行截图与 PR 链接。
- 本任务首次进入 Agent 展示排序领域；无既有 Repo Memory 规定具体排序字段，以上规则直接来自任务需求。
