# BeeCodeAI Computer-local Skills：归属与 Human 查看提案

## 结论摘要

根据最新产品决策，第一版 Skill 放在 Computer 上，不建设 Server 全局 Registry。每台 Computer 以 `~/.agents/skills` 作为 canonical Skill 目录；Claude/Cloud、Codex 等 Runtime 的 Skill 目录统一软链接到该目录，Runtime 从各自入口读取同一份本机 Skill。Server 只转发 Human 查看请求，不保存 Skill 正文作为事实源。

这样保持最小实现：不新增跨 Computer 同步、企业全局共享、Repo scope、复杂 ACL 或版本依赖图。换电脑或同一员工使用多台电脑时，Skill 需要通过显式复制迁移；后续如确实需要共享，再单独设计同步或 Server Registry，不把本地实现提前扩成分布式系统。

## 当前任务的实际交付闭环

本任务不是训练 Agent 如何写 Skill，也不为 Agent 增加管理命令。Agent 已能按 `SKILL.md` 约定直接读写目录和资源；代码侧只补“Human 查看入口”这条链：

1. **整理本机目录（独立任务）**：当前主机已有目录的盘点、清理、迁移和软链接由[整理和规范化 Computer Skills 目录](mention://task/43284)负责，不在本任务代码 PR 内。该任务完成后，Computer 的 canonical 目录为 `~/.agents/skills`。
2. **Daemon Human 查看 API**：在每台 Computer 的 Daemon 增加受管的 list/read 能力，供 Human 查看目录和 `SKILL.md` 正文；不为 Agent 增加 Skill 管理命令或专用 CRUD API。Agent 继续直接读写 `~/.agents/skills`。
3. **Server/Webapp 接线**：Server 不保存 Skill 正文，只把指定 Computer 的查看请求转发给 Daemon；Webapp 在 Computer 管理入口下查看该 Computer 的 Skill。Computer 离线时明确显示不可查看，不回退到其他 Computer。Human 在线编辑/删除如有需要另立范围。
4. **Runtime 发现**：各 Runtime 使用自身已有的 Skills 支持；目录软链接和宿主整理由 #43284 负责。本任务不实现投放、转换、system prompt 注入或 Runtime adapter。
5. **验证**：本任务只验证 Daemon Human list/read、Server 到指定 Computer 的转发、Webapp 查看入口、skillName 路径安全和离线错误；#43284 另行验证目录收敛与软链接。Runtime 继续按现有机制读取同一目录，Computer 间不自动同步。

因此，当前最小实现重点是“Human 查看 API + 管理入口接线”，不是新增 Server Skill 表、宿主目录整理、企业共享同步、Runtime 投放 adapter 或 Agent Skill 管理命令。

## 已核实的现状

### 1. 当前 Skill/Command 事实源在本机 Runtime

- Claude SDK 的 `settingSources` 和 `skills` 选项允许从 Runtime 可见的设置/目录加载 Skill；当前 SDK 文档把 Skill 作为预加载项，并没有 BeeCodeAI 自有 Registry。
- Claude 与 CodeBuddy 适配器当前使用 `settingSources: ['user', 'project']`，因此会发现用户级 Runtime Skills（如 `~/.claude/skills`）；#43284 完成软链接后即可读取 canonical 目录。其他 Runtime（Codex、OpenCode、Pi、Goose、Kimi、Qwen、DeepSeek Harness 等）主要通过各自已有机制接收上下文。
- 因此现有 Skill 的发现依赖宿主机目录或 Runtime 自己的机制；换 Computer、换 Runtime 或改变宿主配置，能力集合可能变化。
- Web/Daemon schema 已出现 `skills` 和上下文用量统计字段，但它们只是 SDK/观测字段，不是可管理的 Skill 产品实体。

### 2. 当前产品数据的所有权边界

- `computers` 有 `ownerUserId`，代表设备归属；`agents` 必须绑定 `computerId`，Session 也按 Computer 运行。
- Memory 通过 `memoryPool` 绑定 Agent，Repo Memory 绑定 Repo；这些对象的 owner 不能套用于 Skill。Skill 第一版明确是 Computer-local 文件能力，而不是 Server 数据对象。
- Credential、Model Provider 等当前是 Server 级资源；Computer 只在执行/物化时使用它们。Skill 第一版明确采用另一种更简单的本机能力边界，不把它们的 Server 级共享模型强行套用到 Skill。
- 当前仓库没有可直接复用的用户级 Skill ACL 或多租户表；第一版也不需要暗造 ACL：同一 Computer 上的 Agent 直接共享本机目录，Human 查看请求只需走目标 Computer 的既有身份与路由链。

### 3. 与企业版后续权限工作的关系

- 企业版相关设计已确认“单企业私有化部署，不做公有云多租户”；Human、Computer、Agent 是独立 Principal，Computer owner 先是归属事实，不自动成为业务权限条件。
- H/E 用户与执行面已经把账号、Computer、Daemon、Agent Session 的身份接缝建立起来；后续完整 Repo/资源权限仍是独立工作，当前不能把尚未批准的 Repo member/visibility 规则假定为 Skill 合同。
- 最新决策是不做上述 Server 全局 Registry；Computer 本地目录就是第一版事实源。未来 Repo 权限或跨 Computer 共享如果成为明确需求，应另立任务设计同步和 `effectiveRepoAccess` 接入，不能在本任务中隐式增加。

## 归属方案比较

| 方案 | 用户旅程 | 优点 | 主要问题 | 结论 |
| --- | --- | --- | --- | --- |
| Computer 绑定 | 在电脑 A 安装/生成，电脑 B 不可见 | 与当前宿主目录最接近；实现和故障隔离简单 | 多电脑重复维护；换机需显式迁移；员工经验不会自动复用 | 第一版采用 |
| 用户级共享 | 员工在电脑 A 生成，自己的电脑 B 可用，其他员工不可见 | 兼顾个人经验和多设备同步 | 需要 User→Skill owner、授权、转交、离职、共享给同事等新合同；与“系统全局可复用”目标冲突 | 可作为未来扩展，不进第一版 |
| Server/企业级共享 | 同一 Server 下所有允许使用的用户和 Computer 可见 | 一次管理、多设备一致、跨 Runtime 可复用、易审计 | 需要同步、权限和冲突治理 | 后续再评估 |

## 推荐产品语义

### 归属

1. 每台 Computer 的 Skills 事实源是 `~/.agents/skills`；其他 Runtime 的目录由独立整理任务指向该目录。Daemon 读取该目录，不在 Server 建立镜像或数据库副本。
2. Skill 的正文、资源、启停状态都以本机受管目录为准；同一 Computer 上的所有 Agent 无条件共享这些 Skill，不设置 Agent/User/Task 级权限；Server 不承诺跨 Computer 一致性。
3. Agent 自己总结出的 Skill 可以直接写入当前 Computer 的目录；Human 也可通过已有文件能力写入。是否复制到其他 Computer 属于显式迁移动作，不由 Server 自动完成。
4. 目录统一、冲突处理和软链接建立由[整理和规范化 Computer Skills 目录](mention://task/43284)负责；本任务不重复实现迁移脚本或清理逻辑。

来源（程序安装、Human 编写、Agent 总结）可以作为目录展示信息，但不改变共享边界。写入某台 Computer 的 `~/.agents/skills` 即成为该 Computer 可见的 Skill；不需要先发布到 Server，也不会自动出现在其他 Computer。

Computer 的 `ownerUserId` 继续只承担设备管理和执行路由责任；Skill 在第一版直接随 Computer 存储，因此员工 A 在电脑 1 写入的 Skill 不会自动出现在电脑 2。需要迁移时由 Human/Agent 在目标 Computer 显式复制，避免偷偷引入跨设备同步。

### 访问与管理

 - 读取：Human 在 Webapp 选择目标 Computer 后，通过 Server 转发到该 Computer 的 Daemon，查看 Skills 目录和 `SKILL.md` 正文。Computer 离线时明确返回不可查看，不回退其他 Computer。
 - 写入与启停：Agent 继续使用已有文件读写能力直接创建、编辑、启用、停用和删除；本任务不新增 Agent Skill 管理命令或专用 CRUD API。同一 Computer 上所有 Agent 共享文件结果。
 - Webapp 管理入口只承担查看，不把 Server 当作正文事实源；Human 若要编辑或删除，继续使用已有 Computer 文件能力，除非另立产品范围。
 - Runtime 投放：各 Runtime 使用现有 Skills 发现和加载机制；本任务不新增目录层、正文层、上下文注入、按需读取协议或 adapter。

## 数据模型（Computer 文件事实源）

本版不新增数据库表，也不把 Skill 正文复制到 Server。Daemon 请求时读取 `~/.agents/skills`，每个一级子目录视为一个 Skill 包：

```text
~/.agents/skills/<skill-name>/
├── SKILL.md                 # 必选主说明
├── references/              # 可选
├── templates/               # 可选
├── scripts/                 # 可选，不由查看 API 执行
└── assets/                  # 可选
```

目录名是本机稳定定位键（仅允许单个安全路径段）。列表项是计算结果而非持久实体；Daemon 只读取 `SKILL.md` 头部 frontmatter 的有界字节窗口：

```ts
type SkillListItem = {
  name: string
  title: string | null
  description: string | null
}
```

卡片主行使用 `title`，缺失时降级为 `name`；副行使用 `description`，缺失时隐藏。不返回状态、资源或更新时间等详情页未使用的数据。

## API 与错误合同

API 命名沿用现有 Computer RPC：Server 是 Human 入口，Daemon 是 Computer 文件读取端。所有请求都带目标 `computerId`，Server 通过现有 `computerTarget` 选路，绝不回退其他 Computer。

### Server → Human RPC

```text
computer/skillList
request:  { computerId: positive integer }
response: { items: Array<{ name: string; title: string | null; description: string | null }> }

computer/skillRead
request:  { computerId, skillName: safe path segment }
response: HTTP text stream (`text/markdown`)
headers:  Content-Type: text/markdown, Content-Length
body:     SKILL.md UTF-8 bytes
```

### Daemon RPC

```text
daemon/skill/list
request:  {}
response: { items: Array<{ name: string; title: string | null; description: string | null }> }

daemon/skill/read
request:  { skillName: safe path segment }
response: BinaryResult for `<skill-name>/SKILL.md` (`text/markdown`)
```

Daemon 端必须先规范化 `skillName`，再用 canonical 根目录约束 `realpath`；只读取 `<skill-name>/SKILL.md`，拒绝绝对路径、`..`、中间 symlink、目录读取和超出单文件上限的内容。正文复用现有 `BinaryResult` → `daemonClient.stream` → Server HTTP 流式通道。读取失败只区分既有 `ComputerOffline` 与 `SkillReadFailed`，不回显底层 errno、宿主绝对路径或正文。

### Webapp SDK 与页面状态

新增 `computer.skillList({ computerId })` 与 `computer.skillRead({ computerId, skillName })`；列表 schema 为 `items[].name/title/description`，frontmatter 只解析文件头部有界窗口，正文使用现有 text/binary stream client。进入详情时请求一次 `SKILL.md`，原文与渲染视图共用同一份响应，关闭页面后不轮询。请求代次绑定 `computerId + skillName`，旧响应不得覆盖新条目。

## Webapp 界面布局与交互

入口放在 Computer 详情页身份卡之后、安装区之前。概览区只显示目录摘要，避免把长正文塞入详情页：

```text
┌──────────────────────────────┐
│ Computer 名称          在线   │
│ 版本 / ID / 归属              │
├──────────────────────────────┤
│ ✦ Skills                 12 › │  ← 点击进入列表
├──────────────────────────────┤
│ 安装 / 重新安装          ˅     │
├──────────────────────────────┤
│ Runtime 状态                  │
└──────────────────────────────┘
```

目录页顶部保留返回键、Computer 名称和 `~/.agents/skills` canonical 提示；列表按名称稳定排序。每个 Skill 使用一个白色 `rounded-2xl` 卡片：主行显示 frontmatter `title`（缺失降级为目录名），副行显示 `description`（缺失则隐藏），点击卡片进入 Skill 详情页。

列表页线框（浅灰页面底色，白色 `rounded-2xl` 内容卡片）：

```text
┌──────────────────────────────┐
│ ‹  Skills                    │  ← 既有页头返回键
│    我的开发电脑               │
├──────────────────────────────┤
│ ┌──────────────────────────┐ │
│ │ ✦ 变更验证             › │ │
│ │   变更后的验证步骤       │ │  ← title + description
│ └──────────────────────────┘ │
│ ┌──────────────────────────┐ │
│ │ ✦ 代码审查             › │ │
│ │   代码审查与证据整理     │ │
│ └──────────────────────────┘ │
│                              │
│ 目录：~/.agents/skills       │  ← 低强调提示
└──────────────────────────────┘
```

空目录时保留同一页头和卡片，只将列表内容替换为居中的“这台电脑还没有 Skills”，下方提示可由 Agent 在 `~/.agents/skills` 创建 `SKILL.md`。无法解析 frontmatter 的坏包仍显示目录名，点击后在详情页显示“无法读取 SKILL.md”和重试。

详情页是首版核心：顶部显示 Skill 名称和返回键，下方提供两个同级视图按钮“渲染”和“原文”。“渲染”使用 Markdown 组件展示标题、列表、代码块和链接；“原文”使用等宽字体保留换行和标点，支持复制全文。两种视图共用同一份 `SKILL.md` 响应，不额外请求或维护两份内容。

详情页·渲染视图线框：

```text
┌──────────────────────────────┐
│ ‹  change-verification       │
├──────────────────────────────┤
│ ┌──────────────┬───────────┐ │
│ │ 渲染（选中） │   原文    │ │  ← 同级 Tab
│ └──────────────┴───────────┘ │
│ ┌──────────────────────────┐ │
│ │ 变更验证                  │ │
│ │                          │ │
│ │ ## 目标                   │ │
│ │ 在修改完成后确认……        │ │
│ │                          │ │
│ │ 1. 读取变更范围           │ │
│ │ 2. 运行相关门禁           │ │
│ │                          │ │
│ │ ┌──────────────────────┐ │ │
│ │ │ npm test             │ │ │  ← Markdown 代码块
│ │ │                      │ │ │
│ │ └──────────────────────┘ │ │
│ └──────────────────────────┘ │  ← 白色 rounded-2xl 卡片
└──────────────────────────────┘
```

详情页·原文视图线框：

```text
┌──────────────────────────────┐
│ ‹  change-verification       │
├──────────────────────────────┤
│ ┌───────────┬──────────────┐ │
│ │   渲染    │ 原文（选中） │ │
│ └───────────┴──────────────┘ │
│                       [复制] │  ← 复制全文
│ ┌──────────────────────────┐ │
│ │ # 变更验证                │ │
│ │                          │ │
│ │ ## 目标                   │ │
│ │ 在修改完成后确认……        │ │
│ │                          │ │
│ │ 1. 读取变更范围           │ │
│ │ 2. 运行相关门禁           │ │
│ └──────────────────────────┘ │  ← 等宽、保留原始换行
└──────────────────────────────┘
```

页面状态保持最小：加载中显示骨架；离线显示“电脑离线，无法查看 Skills”，不回退其他 Computer；空目录说明可由 Agent 在 `~/.agents/skills` 创建 `SKILL.md`；读取失败显示“无法读取 SKILL.md”和“重试”，不展示半截内容或宿主绝对路径。视图按钮可键盘切换，详情返回后焦点回到原条目，360px 窄屏不截断标题。

## 受管包和安全边界（第一版建议）

- 逻辑格式沿用 Runtime 当前支持的 `SKILL.md` 目录包；本任务只在 Human 查看时做路径边界校验，不引入新的导入协议或执行器。
- 读取路径只接受 Skill 名称，拒绝 `..`、绝对路径和中间符号链接；`SKILL.md` 设置明确单文件大小上限。
- scripts/templates/assets/references 只是资源类型，不获得额外权限；真正执行仍受现有工作目录、工具权限和 Command Guard 约束。
- Daemon 返回的资源内容必须限制在 canonical 根目录内，不回显宿主绝对路径、密钥或原始内部错误。

## 已确定范围与唯一待定实现细节

1. 第一版以 Computer 本地 `~/.agents/skills` 为事实源，不做 Server 全局共享、跨 Computer 同步或 Repo scope。
2. Human 和 Agent 都可以直接写内容；Agent 可以直接启用、停用和删除；同一 Computer 上所有 Agent 开放共享。
3. 当前代码只补 Human 查看链路：Daemon list/read、Server 指定 Computer 转发、Webapp 查看入口。Agent 管理和 Runtime 投放不在本任务。
4. API 响应字段和错误码已经确定；进入实施后只需确定 `SKILL.md` 单文件大小上限数值，这不改变产品归属。

## 验证闭环（进入 developing 后）

- 指定 Computer 在线时，Human 可通过 Server→Daemon 正式链路列出 Skill 名称并读取 `SKILL.md`；离线时返回明确不可查看错误。
- 传入路径穿越、绝对路径、越界 symlink 或超大文件时，Daemon fail closed，不泄露宿主路径。
- Agent 直接写入、启停或删除文件后，同一 Computer 的列表能反映目录事实；不要求 Server 持久化或跨 Computer 一致。
- #43284 单独验证 `~/.agents/skills` canonical 化和 Runtime 软链接；本任务不把其环境整理证据混入代码 PR。

## 新 Computer 与迁移边界

本任务和 #43284 都不在 Daemon 启动时自动创建软链接。#43284 只整理当前主机；新 Computer 首次安装期间允许宿主 Runtime 目录并存，待未来独立迁移流程处理。这样不会因启动副作用改写用户目录，也不会把当前主机的整理假设扩散成设备注册协议。

## 开发后验证门禁

- Daemon 单测覆盖路径穿越、中间 symlink、目录读取、单文件/响应超限、缺少 `SKILL.md` 和稳定错误码；`daemon/tests/ownership-cutover.test.ts` 的路由清单同步新增 `daemon/skill/list`、`daemon/skill/read`。
- Server 转发测试覆盖目标 Computer 选择、ComputerOffline、不回退其他 Computer，以及 binary stream 的响应头和错误信封。
- Webapp unit 与页面级 E2E 覆盖详情入口、目录/详情页、原文↔渲染切换、离线/空目录/异常状态、返回焦点和 360px 视口；页面结构变更必须实跑页面级 E2E。
- `SKILL.md` 正文通过现有 BinaryResult 流式通道验证；渲染与原文视图必须证明使用同一响应内容。
