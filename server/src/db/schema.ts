import { sql } from 'drizzle-orm'
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import { AGENT_RUNTIME_TYPES } from '../schemas/runtime-types.js'

const runtimeTypesSql = sql.raw(AGENT_RUNTIME_TYPES.map((value) => `'${value}'`).join(','))
export const computers = sqliteTable('computers', {
  id: text('id').primaryKey(),
  displayName: text('displayName').notNull(),
  daemonEndpoint: text('daemonEndpoint'),
  deletedAt: integer('deletedAt'),
  createdAt: integer('createdAt').notNull(),
  updatedAt: integer('updatedAt').notNull(),
})
export const modelProviders = sqliteTable(
  'modelProviders',
  {
    id: text('id').primaryKey(),
    env: text('env').notNull().default('{}'),
    order: integer('order'),
    createdAt: integer('createdAt').notNull(),
    updatedAt: integer('updatedAt').notNull(),
  },
  (table) => [check('modelProviders_env_json', sql`json_valid(${table.env})`)],
)
export const credentials = sqliteTable('credentials', {
  id: text('id').primaryKey(),
  name: text('name').notNull().default(''),
  description: text('description').notNull().default(''),
  instructions: text('instructions').notNull().default(''),
  envText: text('envText').notNull().default(''),
  createdAt: integer('createdAt').notNull(),
  updatedAt: integer('updatedAt').notNull(),
})
export const credentialFiles = sqliteTable(
  'credentialFiles',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    credentialId: text('credentialId')
      .notNull()
      .references(() => credentials.id),
    name: text('name').notNull(),
    content: text('content').notNull(),
    contentEncoding: text('contentEncoding').notNull(),
    sizeBytes: integer('sizeBytes').notNull(),
    createdAt: integer('createdAt').notNull(),
    updatedAt: integer('updatedAt').notNull(),
  },
  (table) => [
    uniqueIndex('idx_credentialFiles_identity').on(table.credentialId, table.name),
    index('idx_credentialFiles_credentialId').on(table.credentialId),
  ],
)
export const agents = sqliteTable(
  'agents',
  {
    id: text('id').primaryKey(),
    computerId: text('computerId')
      .notNull()
      .references(() => computers.id),
    displayName: text('displayName').notNull().default(''),
    description: text('description').notNull().default(''),
    providerId: text('providerId').references(() => modelProviders.id),
    runtimeType: text('runtimeType').notNull(),
    builtinModel: text('builtinModel').notNull().default(''),
    messageDeliveryScript: text('message_delivery_script'),
    order: integer('order'),
    createdAt: integer('createdAt').notNull(),
    updatedAt: integer('updatedAt').notNull(),
  },
  (table) => [
    check('agents_runtimeType', sql`${table.runtimeType} IN (${runtimeTypesSql})`),
    index('idx_agents_computerId').on(table.computerId),
  ],
)
export const agentMemories = sqliteTable(
  'agentMemories',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    agentId: text('agentId')
      .notNull()
      .references(() => agents.id),
    content: text('content').notNull(),
    maintainedBy: text('maintainedBy').notNull(),
    createdTaskId: text('createdTaskId'),
    lastUsedTaskId: text('lastUsedTaskId'),
    lastActivatedAt: integer('lastActivatedAt').notNull(),
    createdAt: integer('createdAt').notNull(),
    updatedAt: integer('updatedAt').notNull(),
    deletedAt: integer('deletedAt'),
  },
  (table) => [index('idx_agentMemories_agentId').on(table.agentId)],
)
export const repos = sqliteTable('repos', {
  id: text('id').primaryKey(),
  repoType: text('repoType').notNull(),
  computerId: text('computerId').references(() => computers.id),
  gitUrl: text('gitUrl'),
  branch: text('branch'),
  localPath: text('local_path'),
  description: text('description'),
  subdirectory: text('subdirectory'),
  allowInitScript: integer('allowInitScript', { mode: 'boolean' }).notNull().default(false),
  initSh: text('initSh'),
  workdirCacheJson: text('workdirCacheJson'),
  credentialIds: text('credentialIds').notNull().default('[]'),
  createdAt: integer('createdAt').notNull(),
  updatedAt: integer('updatedAt').notNull(),
})
export const tasks = sqliteTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    num: integer('num').notNull(),
    repoId: text('repoId')
      .notNull()
      .references(() => repos.id),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    status: text('status').notNull(),
    agentIds: text('agentIds').notNull().default('[]'),
    pausedAgentIds: text('pausedAgentIds').notNull().default('[]'),
    executorAgentId: text('executorAgentId'),
    reviewerAgentId: text('reviewerAgentId'),
    lastEventId: integer('lastEventId'),
    relatedIds: text('relatedIds').notNull().default('[]'),
    createdAt: integer('createdAt').notNull(),
    updatedAt: integer('updatedAt').notNull(),
    closedAt: integer('closedAt'),
    isRecurring: integer('isRecurring', { mode: 'boolean' }).notNull().default(false),
    recurrenceRule: text('recurrenceRule'),
    dtstart: integer('dtstart'),
    lastTriggeredAt: integer('lastTriggeredAt'),
    recurringAgentIds: text('recurringAgentIds').notNull().default('[]'),
    nextRunAt: integer('nextRunAt'),
    workflowStage: text('workflowStage').notNull().default('discussing'),
    privilegedMode: integer('privilegedMode', { mode: 'boolean' }).notNull().default(false),
    credentialIds: text('credentialIds').notNull().default('[]'),
    referencedRepoIds: text('referencedRepoIds').notNull().default('[]'),
    autoFollowUpEnabled: integer('autoFollowUpEnabled', { mode: 'boolean' })
      .notNull()
      .default(false),
    autoFollowUpLastActivityAt: integer('autoFollowUpLastActivityAt'),
  },
  (table) => [uniqueIndex('idx_tasks_repo_num').on(table.repoId, table.num)],
)
export const taskEvents = sqliteTable(
  'taskEvents',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    taskId: text('taskId')
      .notNull()
      .references(() => tasks.id),
    type: text('type').notNull(),
    authorId: text('authorId'),
    authorType: text('authorType').notNull(),
    authorTaskId: text('authorTaskId'),
    createdAt: integer('createdAt').notNull(),
    payload: text('payload').notNull(),
  },
  (table) => [index('idx_taskEvents_taskId_id').on(table.taskId, table.id)],
)
export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    taskId: text('taskId')
      .notNull()
      .references(() => tasks.id),
    agentId: text('agentId')
      .notNull()
      .references(() => agents.id),
    computerId: text('computerId')
      .notNull()
      .references(() => computers.id),
    desiredState: text('desiredState').notNull(),
    desiredReason: text('desiredReason'),
    lastStatus: text('lastStatus'),
    lastStatusAt: integer('lastStatusAt'),
    createdAt: integer('createdAt').notNull(),
    updatedAt: integer('updatedAt').notNull(),
    desiredEndedAt: integer('desiredEndedAt'),
  },
  (table) => [
    uniqueIndex('idx_sessions_active_task_agent')
      .on(table.taskId, table.agentId)
      .where(sql`${table.desiredState} = 'active'`),
    index('idx_sessions_computerId').on(table.computerId),
  ],
)
export const attachments = sqliteTable('attachments', {
  id: text('id').primaryKey(),
  taskId: text('taskId')
    .notNull()
    .references(() => tasks.id),
  ownerKind: text('ownerKind').notNull(),
  ownerId: text('ownerId').notNull(),
  filename: text('filename').notNull(),
  mediaType: text('mediaType').notNull(),
  sizeBytes: integer('sizeBytes').notNull(),
  contentRef: text('contentRef').notNull().unique(),
  status: text('status').notNull(),
  createdAt: integer('createdAt').notNull(),
  updatedAt: integer('updatedAt').notNull(),
})
export const collections = sqliteTable('collections', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  repoIds: text('repoIds').notNull().default('[]'),
  order: integer('order').notNull().default(0),
  createdAt: integer('createdAt').notNull(),
  updatedAt: integer('updatedAt').notNull(),
})
export const pullRequests = sqliteTable('pullRequests', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  canonicalUrl: text('canonicalUrl').notNull().unique(),
  platform: text('platform').notNull(),
  host: text('host').notNull(),
  repositoryPath: text('repositoryPath').notNull(),
  number: integer('number').notNull(),
  title: text('title').notNull(),
  state: text('state').notNull(),
  author: text('author'),
  isDraft: integer('isDraft', { mode: 'boolean' }).notNull(),
  headLabel: text('headLabel').notNull(),
  baseLabel: text('baseLabel').notNull(),
  mergeState: text('mergeState').notNull(),
  platformUpdatedAt: integer('platformUpdatedAt').notNull(),
  createdAt: integer('createdAt').notNull(),
  lastRefreshedAt: integer('lastRefreshedAt').notNull(),
})
