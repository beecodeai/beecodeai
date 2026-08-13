import { sql } from 'drizzle-orm'
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import { AGENT_RUNTIME_TYPES } from '../schemas/runtime-types.js'

const runtimeTypesSql = sql.raw(AGENT_RUNTIME_TYPES.map((value) => `'${value}'`).join(','))
export const computers = sqliteTable('computers', {
  id: text('id').primaryKey(),
  displayName: text('display_name').notNull(),
  daemonEndpoint: text('daemon_endpoint'),
  deletedAt: integer('deleted_at'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
})
export const modelProviders = sqliteTable(
  'model_providers',
  {
    id: text('id').primaryKey(),
    env: text('env').notNull().default('{}'),
    order: integer('order'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [check('model_providers_env_json', sql`json_valid(${table.env})`)],
)
export const credentials = sqliteTable('credentials', {
  id: text('id').primaryKey(),
  name: text('name').notNull().default(''),
  description: text('description').notNull().default(''),
  instructions: text('instructions').notNull().default(''),
  envText: text('env_text').notNull().default(''),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
})
export const credentialFiles = sqliteTable(
  'credential_files',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    credentialId: text('credential_id')
      .notNull()
      .references(() => credentials.id),
    name: text('name').notNull(),
    content: text('content').notNull(),
    contentEncoding: text('content_encoding').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('idx_credential_files_identity').on(table.credentialId, table.name),
    index('idx_credential_files_credential_id').on(table.credentialId),
  ],
)
export const agents = sqliteTable(
  'agents',
  {
    id: text('id').primaryKey(),
    computerId: text('computer_id')
      .notNull()
      .references(() => computers.id),
    displayName: text('display_name').notNull().default(''),
    description: text('description').notNull().default(''),
    providerId: text('provider_id').references(() => modelProviders.id),
    runtimeType: text('runtime_type').notNull(),
    builtinModel: text('builtin_model').notNull().default(''),
    messageDeliveryScript: text('message_delivery_script'),
    order: integer('order'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    check('agents_runtime_type', sql`${table.runtimeType} IN (${runtimeTypesSql})`),
    index('idx_agents_computer_id').on(table.computerId),
  ],
)
export const agentMemories = sqliteTable(
  'agent_memories',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id),
    content: text('content').notNull(),
    maintainedBy: text('maintained_by').notNull(),
    createdTaskId: text('created_task_id'),
    lastUsedTaskId: text('last_used_task_id'),
    lastActivatedAt: integer('last_activated_at').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [index('idx_agent_memories_agent_id').on(table.agentId)],
)
export const repos = sqliteTable('repos', {
  id: text('id').primaryKey(),
  repoType: text('repo_type').notNull(),
  computerId: text('computer_id').references(() => computers.id),
  gitUrl: text('git_url'),
  branch: text('branch'),
  localPath: text('local_path'),
  description: text('description'),
  subdirectory: text('subdirectory'),
  allowInitScript: integer('allow_init_script', { mode: 'boolean' }).notNull().default(false),
  initSh: text('init_sh'),
  workdirCacheJson: text('workdir_cache_json'),
  credentialIds: text('credential_ids').notNull().default('[]'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
})
export const tasks = sqliteTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    num: integer('num').notNull(),
    repoId: text('repo_id')
      .notNull()
      .references(() => repos.id),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    status: text('status').notNull(),
    agentIds: text('agent_ids').notNull().default('[]'),
    pausedAgentIds: text('paused_agent_ids').notNull().default('[]'),
    executorAgentId: text('executor_agent_id'),
    reviewerAgentId: text('reviewer_agent_id'),
    lastEventId: integer('last_event_id'),
    relatedIds: text('related_ids').notNull().default('[]'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    closedAt: integer('closed_at'),
    isRecurring: integer('is_recurring', { mode: 'boolean' }).notNull().default(false),
    recurrenceRule: text('recurrence_rule'),
    dtstart: integer('dtstart'),
    lastTriggeredAt: integer('last_triggered_at'),
    recurringAgentIds: text('recurring_agent_ids').notNull().default('[]'),
    nextRunAt: integer('next_run_at'),
    workflowStage: text('workflow_stage').notNull().default('discussing'),
    privilegedMode: integer('privileged_mode', { mode: 'boolean' }).notNull().default(false),
    credentialIds: text('credential_ids').notNull().default('[]'),
    referencedRepoIds: text('referenced_repo_ids').notNull().default('[]'),
    autoFollowUpEnabled: integer('auto_follow_up_enabled', { mode: 'boolean' })
      .notNull()
      .default(false),
    autoFollowUpLastActivityAt: integer('auto_follow_up_last_activity_at'),
  },
  (table) => [uniqueIndex('idx_tasks_repo_num').on(table.repoId, table.num)],
)
export const taskEvents = sqliteTable(
  'task_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id),
    type: text('type').notNull(),
    authorId: text('author_id'),
    authorType: text('author_type').notNull(),
    authorTaskId: text('author_task_id'),
    createdAt: integer('created_at').notNull(),
    payload: text('payload').notNull(),
  },
  (table) => [index('idx_task_events_task_id_id').on(table.taskId, table.id)],
)
export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id),
    computerId: text('computer_id')
      .notNull()
      .references(() => computers.id),
    desiredState: text('desired_state').notNull(),
    desiredReason: text('desired_reason'),
    lastStatus: text('last_status'),
    lastStatusAt: integer('last_status_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    desiredEndedAt: integer('desired_ended_at'),
  },
  (table) => [
    uniqueIndex('idx_sessions_active_task_agent')
      .on(table.taskId, table.agentId)
      .where(sql`${table.desiredState} = 'active'`),
    index('idx_sessions_computer_id').on(table.computerId),
  ],
)
export const attachments = sqliteTable('attachments', {
  id: text('id').primaryKey(),
  taskId: text('task_id')
    .notNull()
    .references(() => tasks.id),
  ownerKind: text('owner_kind').notNull(),
  ownerId: text('owner_id').notNull(),
  filename: text('filename').notNull(),
  mediaType: text('media_type').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  contentRef: text('content_ref').notNull().unique(),
  status: text('status').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
})
export const collections = sqliteTable('collections', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  repoIds: text('repo_ids').notNull().default('[]'),
  order: integer('order').notNull().default(0),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
})
export const pullRequests = sqliteTable('pull_requests', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  canonicalUrl: text('canonical_url').notNull().unique(),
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
})
