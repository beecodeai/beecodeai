# API 契约 - 任务驱动 APP

> 共享参考文档，daemon 和 web 两侧实现必须遵循此契约

---

## 通用约定

- 所有 API 通过 `POST /api/{module}/{action}` 访问
- 请求/响应均为 JSON
- 时间戳使用 integer (epoch ms)
- ID 使用 slug 格式（小写字母+连字符）
- agent_ids 使用 JSON 数组存储

---

## Repo API

### POST /api/repo/list
请求: `{}`
响应: `RepoListResponse[]`（不返回配置正文）

### POST /api/repo/get
请求: `{ id: string }`
响应: `RepoResponse`

### POST /api/repo/create
请求: `CreateRepoParams`
响应: `RepoResponse`

### POST /api/repo/update
请求: `UpdateRepoParams`
响应: `RepoResponse`

### POST /api/repo/delete
请求: `{ id: string }`
响应: `{ ok: true }`

### 类型定义

```typescript
interface RepoResponse {
  id: string           // slug
  repo_type: 'git' | 'local_path'
  git_url: string | null
  branch: string       // 默认 'main'
  description: string | null
  subdirectory: string | null
  local_path: string | null
  allow_init_script: boolean
  init_sh: string | null              // 非 null 时覆盖仓库 .beecodeai/init.sh
  workdir_cache_json: string | null   // 非 null 时覆盖仓库 .beecodeai/workdir-cache.json
  credential_ids: string[]
  created_at: number
  updated_at: number
}

interface RepoListResponse extends Omit<RepoResponse, 'init_sh' | 'workdir_cache_json'> {
  init_source: 'repo_file' | 'database'
  workdir_cache_source: 'repo_file' | 'database'
}

interface CreateRepoParams {
  id: string           // slug，用户输入
  git_url?: string
  branch?: string      // 默认 'main'
  description?: string
  init_sh?: string | null
  workdir_cache_json?: string | null
}

interface UpdateRepoParams {
  id: string
  git_url?: string
  branch?: string
  description?: string
  init_sh?: string | null
  workdir_cache_json?: string | null
}
```

`init_sh` 与 `workdir_cache_json` 是两个独立的可选 Repo 配置来源：`null` 表示使用仓库内同名文件；字符串表示使用 Repo 对象中的原文并覆盖文件。两者不可合并。`allow_init_script=false` 时两类配置均不执行。

`subdirectory` 是 clone/cache hydrate 完成后必须已经存在的仓库内目录。它不能由 `init_sh` 创建；缺失、不是目录或 realpath 越出 clone root 时，session 会写入 warning 并回退仓库根目录。这是破坏性收紧：旧配置若依赖 Init 创建子目录，必须先把目录提交到仓库或由 cache hydrate 产出。

Workdir Cache 命令在 Repo 用户的 login shell 环境中执行。所有会改变 build output 的环境输入必须通过 `inputCommands` 声明（例如 `node --version`）；漏声明导致跨环境复用不匹配输出属于配置错误。`inputCommands` 成功但 stdout 为空或仅空白时，本轮 cache fail-close。

daemon 管理 source cache 与 workdir 的 Git clone/fetch/reset/remote 等操作也通过同一 login shell 原语执行。Git executable、proxy、credential helper 等由用户登录环境与 `~/.gitconfig` 决定，不读取或固化 systemd 服务的 PATH；需要 stdout 的查询使用独立 fd 捕获，login profile 输出不会污染解析结果。

---

## Task API

### POST /api/task/list
请求: `{ repo_id?: string, status?: 'open' | 'closed' }`
响应: `TaskResponse[]`

### POST /api/task/get
请求: `{ id: string }`
响应: `TaskResponse`

### POST /api/task/create
请求: `CreateTaskParams`
响应: `TaskResponse`

### POST /api/task/update
请求: `UpdateTaskParams`
响应: `TaskResponse`

### POST /api/task/updateAutoFollowUp
请求: `{ id: string, enabled: boolean, author_id: string, author_type: 'human' | 'agent', author_task_id?: string }`
响应: `TaskResponse`

Boss 可开启或关闭；Agent 不能开启，仅目标 Task 的 reviewer 可关闭。重复提交当前状态是幂等操作。开启后，daemon 在任务可工作且连续 15 分钟无 Agent 评论时向原 Task 写入 system 跟进评论。

### POST /api/task/close
请求: `{ id: string, permanent?: boolean }`
响应: `TaskResponse`

`permanent: true` 永久关闭重复任务（不创建下一个实例，设置 `is_recurring=false`，保留配置字段以便后续复用）。仅对重复任务生效。

### POST /api/task/reopen
请求: `{ id: string }`
响应: `TaskResponse`

### POST /api/task/assignAgent
请求: `{ id: string, agent_id: string }`
响应: `TaskResponse`

### POST /api/task/unassignAgent
请求: `{ id: string, agent_id: string }`
响应: `TaskResponse`

### 类型定义

```typescript
interface TaskResponse {
  id: string           // {repo_id}_{num}
  num: number
  repo_id: string
  title: string
  status: 'open' | 'closed'
  agent_ids: string[]  // JSON array
  stage: string | null // legacy Stage，与 Workflow 独立
  workflow_stage: 'discussing' | 'proposed' | 'developing' | 'reviewing' | 'acceptance' | 'done'
  last_event_id: number | null
  created_at: number
  updated_at: number
  closed_at: number | null
  auto_follow_up_enabled: boolean
  auto_follow_up_last_activity_at: number | null
}

interface CreateTaskParams {
  repo_id: string
  title: string
}

interface UpdateTaskParams {
  id: string
  title?: string
}
```

---

## Comment API

### POST /api/comment/list
请求: `{ task_id: string }`
响应: `CommentResponse[]`

### POST /api/comment/create
请求: `CreateCommentParams`
响应: `CommentResponse`

### 类型定义

```typescript
interface CommentResponse {
  id: number           // AUTOINCREMENT from 100001
  repo_id: string
  task_id: string
  author_id: string | null  // agent 时为 slug，human/system 时为 null
  author_type: 'agent' | 'human' | 'system' // system 仅 daemon 出站
  content: string
  created_at: number
  workflow_action?: WorkflowAction
  old_stage?: WorkflowStage | string | null
  new_stage?: WorkflowStage | string | null
}

interface CreateCommentParams {
  task_id: string
  author_id?: string   // agent 时为 slug
  author_type: 'agent' | 'human'
  content: string
  stage?: string                 // legacy Stage
  workflow_action?: WorkflowAction
}

type WorkflowStage =
  | 'discussing'
  | 'proposed'
  | 'developing'
  | 'reviewing'
  | 'acceptance'
  | 'done'

type WorkflowAction =
  | 'propose'
  | 'request-revision'
  | 'approve-proposal'
  | 'request-review'
  | 'request-changes'
  | 'approve-for-acceptance'
  | 'reject'
  | 'accept'
  | 'rediscuss'
  | 'end'
```

`stage` 与 `workflow_action` 互斥。带 `workflow_action` 时，客户端提交动作和评论，目标 Workflow 阶段由 daemon 状态机决定；成功写入一条 `workflow_action` Task Event 并原子更新 `tasks.workflow_stage`。Agent 的 Workflow 评论始终必填。Boss 执行 `approve-proposal`、`accept`、`end`、`enter-privileged`、`exit-privileged` 时可提交空字符串，daemon 原样保存为空内容的独立 Workflow 事件；其余 Boss 动作仍要求非空评论。

权限与转换：

| 动作 | 转换 | 允许执行者 |
| --- | --- | --- |
| `propose` | discussing → proposed | reviewer |
| `request-revision` | proposed → discussing | Boss、reviewer |
| `approve-proposal` | proposed → developing | Boss |
| `request-review` | developing → reviewing | executor |
| `request-changes` | reviewing → developing | reviewer |
| `approve-for-acceptance` | reviewing → acceptance | reviewer |
| `reject` | acceptance → developing | Boss、reviewer |
| `accept` | acceptance → done | Boss |
| `end` | discussing/proposed/developing/reviewing/acceptance → done | Boss |
| `rediscuss` | developing/reviewing/acceptance → discussing | Boss、reviewer |
| `rediscuss` | done → discussing | Boss |

特权模式下，当前 active executor 仍可执行合法来源阶段上的 Boss 动作。

---

## Pull Request API

### POST /api/pull-request/view
请求: `{ url: string }`
响应: 平台无关的实时 `PullRequestSnapshot`

### POST /api/pull-request/merge
请求（二选一）:

- Boss 界面：`{ task_id: string; url: string; author_type: 'human' }`
- Agent CLI：`{ task_id: string; url: string; author_id: string; author_type: 'agent'; author_task_id: string }`

响应: `{ outcome: 'merged' | 'not_merged'; cli_succeeded: boolean; cli_failure_reason: PullRequestFailureReason | null; snapshot: PullRequestSnapshot; diagnostic: string | null }`

human 请求保持界面合并行为不变。agent 请求必须来自同一 Task 的当前在岗 executor；daemon 会在执行 merge 前读取实时 snapshot，受保护目标分支（main/master/develop/developer/release/release/*/releases/prod/production/staging/trunk/live）仅允许在 `prmerge` 阶段合并，非受保护目标分支可在任意 Stage 合并。

授权通过后，daemon 通过注册的平台 adapter 执行一次合并，并以随后刷新得到的实时 snapshot 作为唯一成功判定：post-view 为 `merged` 即返回 `merged`，否则返回 `not_merged`。CLI 结果与有限诊断作为独立事实返回。只有 post-view 明确为 `merged` 时追加一条 `author_type=system` 成功评论；该操作不改变 Task stage。

---

## Session API

### POST /api/session/list
请求: `{ task_id?: string }`
响应: `SessionResponse[]`

### POST /api/session/get
请求: `{ id: string }`
响应: `SessionResponse`

### POST /api/session/create
请求: `CreateSessionParams`
响应: `SessionResponse`

### POST /api/session/close
请求: `{ id: string }`
响应: `SessionResponse`

### 类型定义

```typescript
interface SessionResponse {
  id: string           // UUID
  task_id: string
  agent_id: string
  workdir: string
  status: 'active' | 'ended' | 'failed' | 'interrupted'
  last_read_comment_id: number
  created_at: number
  ended_at: number | null
}

interface CreateSessionParams {
  task_id: string
  agent_id: string
}
```

---

## WebSocket 事件

通过 `GET /ws/stream` 推送，事件格式:

```typescript
// Task 事件
interface TaskCreatedEvent {
  type: 'task.created'
  task: TaskResponse
}

interface TaskUpdatedEvent {
  type: 'task.updated'
  task: TaskResponse
}

// Comment 事件
interface CommentCreatedEvent {
  type: 'comment.created'
  comment: CommentResponse
}

// Session 事件
interface SessionCreatedEvent {
  type: 'session.created'
  session: SessionResponse
}

interface SessionStatusChangedEvent {
  type: 'session.status_changed'
  session_id: string
  status: SessionResponse['status']
}
```

---

## Credential API

一个 Credential 可同时包含环境变量（`env_text`）与多个文件（`files`），文件是具名、可独立编辑的文本或 Base64 二进制。

### POST /api/credential/list
请求: `{}`
响应: `CredentialSummary[]`（不含 env_text 与文件 content）

### POST /api/credential/get
请求: `{ id: string }`
响应: `CredentialDetail`（完整内容：env_text + 所有文件 content，编辑页使用）

### POST /api/credential/create
请求: `CreateCredentialParams`
响应: `CredentialSummary`

### POST /api/credential/update
请求: `UpdateCredentialParams`
响应: `CredentialSummary`

### POST /api/credential/delete
请求: `{ id: string }`
响应: `{ deleted: true }`

### 类型定义

```ts
// 文件公开元数据（不含内容）
interface CredentialFileMeta {
  id: number
  name: string
  content_encoding: 'utf8' | 'base64'
  size_bytes: number
  created_at: number
  updated_at: number
}

// list / create / update 返回（不含 env_text 与文件内容）
interface CredentialSummary {
  id: string
  name: string
  description: string
  instructions: string
  env_configured: boolean
  files: CredentialFileMeta[]
  created_at: number
  updated_at: number
}

// get 返回（含 env_text 与文件 content，编辑页使用）
interface CredentialDetail {
  id: string
  name: string
  description: string
  instructions: string
  env_text: string
  files: Array<CredentialFileMeta & { content: string }>
  created_at: number
  updated_at: number
}

interface CreateCredentialParams {
  id: string
  name?: string
  description?: string
  instructions?: string
  env_text?: string
  files?: CredentialFileWrite[]
}

interface UpdateCredentialParams {
  id: string
  name?: string
  description?: string
  instructions?: string
  env_text?: string
  /** 省略=文件不变；[]=清空；非空=完整文件快照 */
  files?: CredentialFileWrite[]
}

interface CredentialFileWrite {
  name: string
  content: string
  content_encoding: 'utf8' | 'base64'
}
```

### 安全契约

- `list` / `create` / `update` 不返回 env_text 与文件 content；完整内容仅在 `get` 返回（编辑页使用）
- 写接口 files 不传 id / size_bytes（size_bytes 由服务端计算）；文件按 name 快照替换
- env_text 与单文件均 ≤ 100 KiB（100\*1024 bytes），单个 Credential ≤ 32 文件
- Base64：客户端提交前全局去除空白；服务端 `Buffer.from(content,'base64')` 重编码相等校验，通过则原样存储
- 文件名：1-128 ASCII，`[A-Za-z0-9][A-Za-z0-9._-]*`，拒绝路径分隔符、`.`/`..`、控制字符与重复名
- 任务内物化路径：`${BEECODEAI_TASK_DIR}/credentials/{credentialId}.env` 与 `${BEECODEAI_TASK_DIR}/credentials/{credentialId}/{filename}`（0700 目录、0600 文件、原子写入）
- 错误只返回字段/类别，不含内容片段

---

## 错误码

```
TaskNotFound
TaskExists
CommentNotFound
RepoNotFound
RepoExists
SessionNotFound
SessionExists
AgentNotAssigned
CredentialNotFound
CredentialExists
```
