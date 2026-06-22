# API 契约 - 任务驱动 APP

> 共享参考文档，daemon 和 web 两侧实现必须遵循此契约

---

## 通用约定

- 所有 API 通过 `POST /api/{module}/{action}` 访问
- 请求/响应均为 JSON
- 时间戳使用 integer (epoch ms)
- ID 使用 slug 格式（小写字母+连字符）
- labels 和 agent_ids 使用 JSON 数组存储

---

## Repo API

### POST /api/repo/list
请求: `{}`
响应: `RepoResponse[]`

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
  git_url: string | null
  branch: string       // 默认 'main'
  description: string | null
  created_at: number
  updated_at: number
}

interface CreateRepoParams {
  id: string           // slug，用户输入
  git_url?: string
  branch?: string      // 默认 'main'
  description?: string
}

interface UpdateRepoParams {
  id: string
  git_url?: string
  branch?: string
  description?: string
}
```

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

### POST /api/task/close
请求: `{ id: string }`
响应: `TaskResponse`

### POST /api/task/reopen
请求: `{ id: string }`
响应: `TaskResponse`

### POST /api/task/addLabel
请求: `{ id: string, label: string }`
响应: `TaskResponse`

### POST /api/task/removeLabel
请求: `{ id: string, label: string }`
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
  labels: string[]     // JSON array
  agent_ids: string[]  // JSON array
  last_event_id: number | null
  created_at: number
  updated_at: number
  closed_at: number | null
}

interface CreateTaskParams {
  repo_id: string
  title: string
  labels?: string[]
}

interface UpdateTaskParams {
  id: string
  title?: string
  labels?: string[]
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
  author_id: string | null  // agent 时为 slug，human 时为 null
  author_type: 'agent' | 'human'
  content: string
  created_at: number
}

interface CreateCommentParams {
  task_id: string
  author_id?: string   // agent 时为 slug
  author_type: 'agent' | 'human'
  content: string
}
```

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
```
