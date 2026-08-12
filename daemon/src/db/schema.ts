/**
 * Drizzle ORM schema — agents + repos + tasks + comments + task_events + sessions 表定义
 *
 * 字段名使用 camelCase（drizzle 惯例），映射到 snake_case 列名。
 * 时间戳存储为 integer epoch ms，不使用 drizzle 的 Date 转换。
 * JSON 数组字段（agentIds 等）存储为 JSON 字符串，手动 parse/stringify。
 */
import { sql } from 'drizzle-orm'
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

export const agents = sqliteTable('agents', {
  id: text('id').primaryKey(),
  displayName: text('display_name').notNull().default(''),
  providerId: text('provider_id').notNull().default(''),
  /** Agent 描述，注入系统提示作为身份信息 */
  description: text('description').notNull().default(''),
  /** Agent Runtime 类型；external 不创建 Session */
  runtimeType: text('runtime_type').notNull().default('claude'),
  /** Runtime 内置模型名称，空字符串表示使用默认模型或不使用内置模型 */
  builtinModel: text('builtin_model').notNull().default(''),
  /** 外部 Agent 的受信任 JavaScript 消息投递脚本 */
  messageDeliveryScript: text('message_delivery_script'),
  /** 排序序号，null 排最后。值越小越靠前 */
  order: integer('order'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
})

export const agentMemories = sqliteTable(
  'agent_memories',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    agentId: text('agent_id').notNull(),
    content: text('content').notNull(),
    maintainedBy: text('maintained_by').notNull(),
    createdTaskId: text('created_task_id'),
    lastUsedTaskId: text('last_used_task_id'),
    lastActivatedAt: integer('last_activated_at').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('agent_memories_maintained_by_check', sql`${table.maintainedBy} IN ('human', 'agent')`),
    index('idx_agent_memories_agent_current_activity')
      .on(table.agentId, table.lastActivatedAt, table.id)
      .where(sql`${table.deletedAt} IS NULL`),
    index('idx_agent_memories_agent_forgotten')
      .on(table.agentId, table.deletedAt)
      .where(sql`${table.deletedAt} IS NOT NULL`),
  ],
)

export const repos = sqliteTable(
  'repos',
  {
    id: text('id').primaryKey(),
    /** 代码库类型：'git'（默认）| 'local_path'（固定路径） */
    repoType: text('repo_type').notNull().default('git'),
    gitUrl: text('git_url'),
    branch: text('branch').default('main'),
    description: text('description'),
    /** 工作子目录（相对路径），用于 Monorepo 支持；null 表示使用仓库根目录 */
    subdirectory: text('subdirectory'),
    /** 固定本地路径（仅 repo_type='local_path' 时使用），支持 ~ 展开为 home 目录 */
    localPath: text('local_path'),
    /** 是否允许执行 .beecodeai/init.sh 初始化脚本（安全 opt-in，默认关闭） */
    allowInitScript: integer('allow_init_script').notNull().default(0),
    /** Repo 配置的 init.sh 原文；null 表示使用仓库内 .beecodeai/init.sh */
    initSh: text('init_sh'),
    /** Repo 配置的 workdir-cache.json 原文；null 表示使用仓库内文件 */
    workdirCacheJson: text('workdir_cache_json'),
    /** 关联的凭证 ID 列表（JSON 数组），无需在任务中手动 @ 即可默认可用。不做级联删除。 */
    credentialIds: text('credential_ids').notNull().default('[]'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [index('idx_repos_created_at').on(table.createdAt)],
)

export const tasks = sqliteTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    num: integer('num').notNull(),
    repoId: text('repo_id').notNull(),
    title: text('title').notNull(),
    /** 任务描述/重复任务模板（任务状态，从 TaskConfig 读，不写入事件） */
    description: text('description').notNull().default(''),
    status: text('status').notNull().default('open'),
    /** JSON 数组字符串，存储分配的 agent ID 列表 */
    agentIds: text('agent_ids').notNull().default('[]'),
    /** 最新事件 ID */
    lastEventId: integer('last_event_id'),
    /** JSON 数组字符串，关联 Task ID 列表 */
    relatedIds: text('related_ids').notNull().default('[]'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    closedAt: integer('closed_at'),
    /** 是否为重复任务 */
    isRecurring: integer('is_recurring').notNull().default(0),
    /** RRULE 规则部分（RFC 5545，不含 DTSTART），null 表示手动触发 */
    recurrenceRule: text('recurrence_rule'),
    /** 起始时间（UTC epoch ms），与 recurrenceRule 分离存储；每次触发后推进到上次 occurrence */
    dtstart: integer('dtstart'),
    /** 上次触发时间戳（epoch ms） */
    lastTriggeredAt: integer('last_triggered_at'),
    /** JSON 数组字符串，重复任务预定义的 agent ID 列表（模板配置，trigger 时复制到 agent_ids） */
    recurringAgentIds: text('recurring_agent_ids').notNull().default('[]'),
    /** 下次触发时间（UTC epoch ms），调度器扫描字段；null 表示不再触发 */
    nextRunAt: integer('next_run_at'),
    /** 当前阶段 slug，引用 stages.id；null 表示未设置阶段 */
    stage: text('stage'),
    /** 固定六阶段 Workflow 投影；null 由任务类型解析默认阶段。 */
    workflowStage: text('workflow_stage'),
    /** Boss 显式开启的 break-glass 特权；权限随当前 executor 角色转移。 */
    privilegedMode: integer('privileged_mode', { mode: 'boolean' }).notNull().default(false),
    /** JSON 数组字符串，暂停的 agent ID 列表。与 agent_ids 互斥，不在 agent_ids 中 */
    pausedAgentIds: text('paused_agent_ids').notNull().default('[]'),
    /** 当前执行职责持有人；null 仅表示 Task 没有成员 */
    executorAgentId: text('executor_agent_id'),
    /** 当前审查职责持有人；null 仅表示 Task 没有成员 */
    reviewerAgentId: text('reviewer_agent_id'),
    /** JSON 数组字符串，任务引用的 credential ID 列表（从 markdown mention 解析投影，去重）。不做级联删除。 */
    credentialIds: text('credential_ids').notNull().default('[]'),
    /** JSON 数组字符串，任务引用的 repo ID 列表（从 markdown mention 解析投影，去重）。不做级联删除。 */
    referencedRepoIds: text('referenced_repo_ids').notNull().default('[]'),
    /** 是否开启 Task 自动跟进。 */
    autoFollowUpEnabled: integer('auto_follow_up_enabled').notNull().default(0),
    /** 最近一次重新开始自动跟进观察周期的时间；null 表示当前暂停观察。 */
    autoFollowUpLastActivityAt: integer('auto_follow_up_last_activity_at'),
  },
  (table) => [
    index('idx_tasks_repo_id').on(table.repoId),
    uniqueIndex('idx_tasks_repo_id_num').on(table.repoId, table.num),
    index('idx_tasks_status').on(table.status),
    index('idx_tasks_created_at').on(table.createdAt),
    index('idx_tasks_updated_at').on(table.updatedAt),
    index('idx_tasks_last_event_id').on(table.lastEventId),
    index('idx_tasks_is_recurring').on(table.isRecurring),
    index('idx_tasks_next_run_at').on(table.nextRunAt),
    index('idx_tasks_stage').on(table.stage),
    index('idx_tasks_auto_follow_up_last_activity_at').on(table.autoFollowUpLastActivityAt),
    index('idx_tasks_workflow_stage').on(table.workflowStage),
  ],
)

export const taskEvents = sqliteTable(
  'task_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    taskId: text('task_id').notNull(),
    type: text('type').notNull(),
    /** agent 时为 slug，human 时为 null */
    authorId: text('author_id'),
    authorType: text('author_type').notNull(),
    createdAt: integer('created_at').notNull(),
    /** comment 内容 */
    content: text('content'),
    /** title_changed */
    oldTitle: text('old_title'),
    newTitle: text('new_title'),
    /** agents_updated — JSON 数组，加入 active 的 agent（新增/恢复） */
    agentsAdded: text('agents_added'),
    /** agents_updated — JSON 数组，待命的 agent（active → paused） */
    agentsPaused: text('agents_paused'),
    /** agents_updated — JSON 数组，彻底移除的 agent */
    agentsRemoved: text('agents_removed'),
    /** agents_updated — 服务端规范化后的成员和职责变更 */
    changesJson: text('changes_json'),
    /** tasks_linked */
    relatedTaskId: text('related_task_id'),
    /** stage_changed — 变更前的阶段 */
    oldStage: text('old_stage'),
    /** stage_changed — 变更后的阶段 */
    newStage: text('new_stage'),
    /** workflow_action — 九个固定领域动作之一 */
    workflowAction: text('workflow_action'),
    /** Agent 产出事件时所在的 Task ID（用于跨 Task 回声过滤 + 审计） */
    authorTaskId: text('author_task_id'),
  },
  (table) => [
    index('idx_task_events_task_id').on(table.taskId),
    index('idx_task_events_type').on(table.type),
    index('idx_task_events_created_at').on(table.createdAt),
  ],
)

/** External PR/MR metadata from the most recent successful platform view. */
export const pullRequests = sqliteTable(
  'pull_requests',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    canonicalUrl: text('canonical_url').notNull(),
    platform: text('platform').notNull(),
    host: text('host').notNull(),
    repositoryPath: text('repository_path').notNull(),
    number: integer('number').notNull(),
    title: text('title').notNull(),
    state: text('state').notNull(),
    author: text('author'),
    isDraft: integer('is_draft', { mode: 'boolean' }).notNull(),
    headLabel: text('head_label').notNull(),
    baseLabel: text('base_label').notNull(),
    mergeState: text('merge_state').notNull(),
    platformUpdatedAt: integer('platform_updated_at').notNull(),
    createdAt: integer('created_at').notNull(),
    lastRefreshedAt: integer('last_refreshed_at').notNull(),
  },
  (table) => [uniqueIndex('idx_pull_requests_canonical_url').on(table.canonicalUrl)],
)

export const collections = sqliteTable('collections', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  /** JSON 数组字符串，存储关联的 repo ID 列表；空数组表示显示全部任务 */
  repoIds: text('repo_ids').notNull().default('[]'),
  order: integer('order').notNull().default(0),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
})

export const stages = sqliteTable('stages', {
  id: text('id').primaryKey(),
  /** 自动评论：任务进入此 stage 时自动发送的评论，纯文本 + @mention，无变量替换 */
  autoComment: text('auto_comment'),
  /** JSON 数组字符串，前端解析 auto_comment 后传入；B2 自动化触发时直接读取 */
  mentionedAgentIds: text('mentioned_agent_ids').notNull().default('[]'),
  /** 是否仅限 Boss（human）切换到此阶段；Agent 调用时会被拒绝 */
  bossOnly: integer('boss_only').notNull().default(0),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
})

export const sessionCheckpoints = sqliteTable(
  'session_checkpoints',
  {
    sessionId: text('session_id').primaryKey(),
    runtimeSessionId: text('runtime_session_id'),
    lastConsumedEventId: integer('last_consumed_event_id').notNull().default(0),
  },
  (table) => [
    check(
      'session_checkpoints_last_consumed_event_id_nonnegative',
      sql`${table.lastConsumedEventId} >= 0`,
    ),
  ],
)

export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id').notNull(),
    agentId: text('agent_id').notNull(),
    workdir: text('workdir').notNull(),
    /** Runtime 类型（冗余 agents.runtime_type，方便 session 级查询无需 JOIN） */
    runtimeType: text('runtime_type').notNull().default('claude'),
    /** Runtime 使用的会话 ID（Codex thread ID / OpenCode session ID / Claude daemon UUID 等）。 */
    runtimeSessionId: text('runtime_session_id'),
    /** 最近一次传给 SDK 的事件 ID（消费点）。新建 session 默认 0 = 从头拉 */
    lastConsumedEventId: integer('last_consumed_event_id').notNull().default(0),
    createdAt: integer('created_at').notNull(),
    endedAt: integer('ended_at'),
    /** 结束原因：NULL=未结束/历史数据, 'closed'=正常关闭, 'failed'=启动失败, 'abandoned'=用户废弃 */
    endedReason: text('ended_reason'),
  },
  (table) => [
    index('idx_sessions_task_id').on(table.taskId),
    index('idx_sessions_agent_id').on(table.agentId),
    index('idx_sessions_ended_at').on(table.endedAt),
    uniqueIndex('idx_sessions_active_unique')
      .on(table.taskId, table.agentId)
      .where(sql`${table.endedAt} IS NULL`),
  ],
)

export const credentials = sqliteTable('credentials', {
  id: text('id').primaryKey(),
  name: text('name').notNull().default(''),
  description: text('description').notNull().default(''),
  /** Markdown 使用说明，注入 Agent 上下文 */
  instructions: text('instructions').notNull().default(''),
  /** .env 格式密钥文本，不注入 Agent 上下文，物化为 tasks/{taskId}/credentials 下的 .env 文件 */
  envText: text('env_text').notNull().default(''),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
})

/**
 * Credential 文件集合 — 一个 Credential 的从属文件
 *
 * - name 是 Credential 内文件的业务身份（唯一），物化后为任务目录中的实际文件名
 * - content 统一 TEXT：contentEncoding='utf8' 存普通文本；'base64' 存规范 RFC 4648 Base64
 * - sizeBytes 由服务端按最终物化字节计算，客户端传入值不可信
 * - 不使用物理外键（项目规范），删除 Credential 时由服务层同事务显式删除子行
 */
export const credentialFiles = sqliteTable(
  'credential_files',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    credentialId: text('credential_id').notNull(),
    name: text('name').notNull(),
    content: text('content').notNull(),
    contentEncoding: text('content_encoding').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('idx_credential_files_credential_id_name').on(table.credentialId, table.name),
    index('idx_credential_files_credential_id').on(table.credentialId),
  ],
)

export const modelProviders = sqliteTable('model_providers', {
  id: text('id').primaryKey(),
  /** JSON 字符串，存储 env 配置（ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL, ANTHROPIC_MODEL 等） */
  env: text('env').notNull().default('{}'),
  /** 排序序号，null 排最后。值越小越靠前 */
  order: integer('order'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
})
