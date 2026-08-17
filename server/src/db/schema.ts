import { sql } from 'drizzle-orm'
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'
import { AGENT_RUNTIME_TYPES } from '../schemas/runtime-types.js'

const runtimeTypesSql = sql.raw(AGENT_RUNTIME_TYPES.map((value) => `'${value}'`).join(','))
export const computers = sqliteTable(
  'computers',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    name: text('name').notNull(),
    daemonEndpoint: text('daemonEndpoint'),
    deletedAt: integer('deletedAt'),
    createdAt: integer('createdAt').notNull(),
    updatedAt: integer('updatedAt').notNull(),
  },
  (table) => [
    check('computers_name_nonempty', sql`length(trim(${table.name})) > 0`),
    uniqueIndex('idx_computers_name').on(sql`${table.name} COLLATE NOCASE`),
  ],
)
export const modelProviders = sqliteTable(
  'modelProviders',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    name: text('name').notNull(),
    env: text('env').notNull().default('{}'),
    order: integer('order'),
    createdAt: integer('createdAt').notNull(),
    updatedAt: integer('updatedAt').notNull(),
  },
  (table) => [
    check('modelProviders_name_nonempty', sql`length(trim(${table.name})) > 0`),
    check('modelProviders_env_json', sql`json_valid(${table.env})`),
    uniqueIndex('idx_modelProviders_name').on(sql`${table.name} COLLATE NOCASE`),
  ],
)
export const credentials = sqliteTable(
  'credentials',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    instructions: text('instructions').notNull().default(''),
    envText: text('envText').notNull().default(''),
    createdAt: integer('createdAt').notNull(),
    updatedAt: integer('updatedAt').notNull(),
  },
  (table) => [
    check('credentials_name_nonempty', sql`length(trim(${table.name})) > 0`),
    uniqueIndex('idx_credentials_name').on(sql`${table.name} COLLATE NOCASE`),
  ],
)
export const credentialFiles = sqliteTable(
  'credentialFiles',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    credentialId: integer('credentialId')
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
    id: integer('id').primaryKey({ autoIncrement: true }),
    computerId: integer('computerId')
      .notNull()
      .references(() => computers.id),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    providerId: integer('providerId').references(() => modelProviders.id),
    runtimeType: text('runtimeType').notNull(),
    builtinModel: text('builtinModel').notNull().default(''),
    order: integer('order'),
    createdAt: integer('createdAt').notNull(),
    updatedAt: integer('updatedAt').notNull(),
  },
  (table) => [
    check('agents_name_nonempty', sql`length(trim(${table.name})) > 0`),
    check('agents_runtimeType', sql`${table.runtimeType} IN (${runtimeTypesSql})`),
    uniqueIndex('idx_agents_name').on(sql`${table.name} COLLATE NOCASE`),
    index('idx_agents_computerId').on(table.computerId),
  ],
)
export const repos = sqliteTable(
  'repos',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    name: text('name').notNull(),
    repoType: text('repoType').notNull(),
    computerId: integer('computerId').references(() => computers.id),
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
  },
  (table) => [
    check('repos_name_nonempty', sql`length(trim(${table.name})) > 0`),
    uniqueIndex('idx_repos_name').on(sql`${table.name} COLLATE NOCASE`),
    uniqueIndex('idx_repos_systemTest')
      .on(table.repoType)
      .where(sql`${table.repoType} = 'systemTest'`),
  ],
)
export const memories = sqliteTable(
  'memories',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    scope: text('scope').notNull(),
    agentId: integer('agentId'),
    repoId: integer('repoId'),
    content: text('content').notNull(),
    maintainedBy: text('maintainedBy').notNull(),
    createdTaskId: integer('createdTaskId'),
    createdAgentId: integer('createdAgentId'),
    lastUsedTaskId: integer('lastUsedTaskId'),
    usedTaskCount: integer('usedTaskCount').notNull().default(0),
    lastActivatedAt: integer('lastActivatedAt').notNull(),
    createdAt: integer('createdAt').notNull(),
    updatedAt: integer('updatedAt').notNull(),
    deletedAt: integer('deletedAt'),
  },
  (table) => [
    check('memories_scope', sql`${table.scope} IN ('agent','repo')`),
    check('memories_owner', sql`(${table.agentId} IS NULL) <> (${table.repoId} IS NULL)`),
    check('memories_usedTaskCount', sql`${table.usedTaskCount} >= 0`),
    index('idx_memories_agentId').on(table.agentId),
    index('idx_memories_repoId').on(table.repoId),
  ],
)
export const memoryReinforces = sqliteTable(
  'memoryReinforces',
  {
    memoryId: integer('memoryId').notNull(),
    taskId: integer('taskId').notNull(),
    createdAt: integer('createdAt').notNull(),
  },
  (table) => [primaryKey({ columns: [table.memoryId, table.taskId] })],
)
export const tasks = sqliteTable('tasks', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  repoId: integer('repoId')
    .notNull()
    .references(() => repos.id),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  status: text('status').notNull(),
  agentIds: text('agentIds').notNull().default('[]'),
  pausedAgentIds: text('pausedAgentIds').notNull().default('[]'),
  executorAgentId: integer('executorAgentId'),
  reviewerAgentId: integer('reviewerAgentId'),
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
  autoFollowUpEnabled: integer('autoFollowUpEnabled', { mode: 'boolean' }).notNull().default(false),
  autoFollowUpLastActivityAt: integer('autoFollowUpLastActivityAt'),
})
export const taskEvents = sqliteTable(
  'taskEvents',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    taskId: integer('taskId')
      .notNull()
      .references(() => tasks.id),
    type: text('type').notNull(),
    authorId: integer('authorId'),
    authorType: text('authorType').notNull(),
    authorTaskId: integer('authorTaskId'),
    createdAt: integer('createdAt').notNull(),
    content: text('content'),
    agentChanges: text('agentChanges'),
    relatedTaskId: integer('relatedTaskId'),
    workflowAction: text('workflowAction'),
    oldStage: text('oldStage'),
    newStage: text('newStage'),
  },
  (table) => [index('idx_taskEvents_taskId_id').on(table.taskId, table.id)],
)
export const sessions = sqliteTable(
  'sessions',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    taskId: integer('taskId')
      .notNull()
      .references(() => tasks.id),
    agentId: integer('agentId')
      .notNull()
      .references(() => agents.id),
    computerId: integer('computerId')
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
  taskId: integer('taskId'),
  filename: text('filename').notNull(),
  extension: text('extension').notNull(),
  mediaType: text('mediaType').notNull(),
  sizeBytes: integer('sizeBytes').notNull(),
  createdAt: integer('createdAt').notNull(),
})
export const collections = sqliteTable(
  'collections',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    name: text('name').notNull(),
    repoIds: text('repoIds').notNull().default('[]'),
    order: integer('order').notNull().default(0),
    createdAt: integer('createdAt').notNull(),
    updatedAt: integer('updatedAt').notNull(),
  },
  (table) => [
    check('collections_name_nonempty', sql`length(trim(${table.name})) > 0`),
    uniqueIndex('idx_collections_name').on(sql`${table.name} COLLATE NOCASE`),
  ],
)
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
