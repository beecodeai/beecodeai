import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from 'drizzle-orm/pg-core'
import type {
  AcceptanceCleanup,
  AcceptanceEnvironment,
  AcceptanceError,
  AcceptanceOwnedResources,
  AcceptanceSummary,
  AcceptanceTarget,
} from '../acceptance-contract.js'
import { AGENT_RUNTIME_TYPES } from '../schemas/runtime-types.js'

const id = (name = 'id') => integer(name).primaryKey().generatedByDefaultAsIdentity()
const timestamp = (name: string) => bigint(name, { mode: 'number' })
const runtimeTypesSql = sql.raw(AGENT_RUNTIME_TYPES.map((value) => `'${value}'`).join(','))
const caseInsensitiveName = (name: string, column: { getSQL(): unknown }) =>
  uniqueIndex(name).on(sql`lower(${column})`)

export const computers = pgTable(
  'computers',
  {
    id: id(),
    name: text('name').notNull(),
    daemonEndpoint: text('daemonEndpoint'),
    instanceId: text('instanceId'),
    platform: text('platform'),
    arch: text('arch'),
    lastReportSeq: bigint('lastReportSeq', { mode: 'number' }).notNull().default(0),
    lastSeenAt: timestamp('lastSeenAt'),
    deletedAt: timestamp('deletedAt'),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
  },
  (table) => [
    check('computers_name_nonempty', sql`length(trim(${table.name})) > 0`),
    check('computers_lastReportSeq', sql`${table.lastReportSeq} >= 0`),
    caseInsensitiveName('idx_computers_name', table.name),
  ],
)

export const modelProviders = pgTable(
  'modelProviders',
  {
    id: id(),
    name: text('name').notNull(),
    env: jsonb('env').$type<Record<string, string>>().notNull().default({}),
    order: integer('order'),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
  },
  (table) => [
    check('modelProviders_name_nonempty', sql`length(trim(${table.name})) > 0`),
    caseInsensitiveName('idx_modelProviders_name', table.name),
  ],
)

export const credentials = pgTable(
  'credentials',
  {
    id: id(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    instructions: text('instructions').notNull().default(''),
    envText: text('envText').notNull().default(''),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
  },
  (table) => [
    check('credentials_name_nonempty', sql`length(trim(${table.name})) > 0`),
    caseInsensitiveName('idx_credentials_name', table.name),
  ],
)

export const credentialFiles = pgTable(
  'credentialFiles',
  {
    id: id(),
    credentialId: integer('credentialId').notNull(),
    name: text('name').notNull(),
    content: text('content').notNull(),
    contentEncoding: text('contentEncoding').notNull(),
    sizeBytes: bigint('sizeBytes', { mode: 'number' }).notNull(),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
  },
  (table) => [
    uniqueIndex('idx_credentialFiles_identity').on(table.credentialId, table.name),
    index('idx_credentialFiles_credentialId').on(table.credentialId),
  ],
)

export const agents = pgTable(
  'agents',
  {
    id: id(),
    computerId: integer('computerId').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    providerId: integer('providerId'),
    runtimeType: text('runtimeType').notNull(),
    builtinModel: text('builtinModel').notNull().default(''),
    order: integer('order'),
    acceptanceRunId: integer('acceptanceRunId'),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
  },
  (table) => [
    check('agents_name_nonempty', sql`length(trim(${table.name})) > 0`),
    check('agents_runtimeType', sql`${table.runtimeType} IN (${runtimeTypesSql})`),
    caseInsensitiveName('idx_agents_name', table.name),
    index('idx_agents_computerId').on(table.computerId),
    index('idx_agents_acceptanceRunId')
      .on(table.acceptanceRunId)
      .where(sql`${table.acceptanceRunId} IS NOT NULL`),
  ],
)

export const repos = pgTable(
  'repos',
  {
    id: id(),
    name: text('name').notNull(),
    repoType: text('repoType').notNull(),
    computerId: integer('computerId'),
    gitUrl: text('gitUrl'),
    branch: text('branch'),
    localPath: text('localPath'),
    description: text('description'),
    subdirectory: text('subdirectory'),
    allowInitScript: boolean('allowInitScript').notNull().default(false),
    initSh: text('initSh'),
    workdirCacheJson: text('workdirCacheJson'),
    credentialIds: jsonb('credentialIds').$type<number[]>().notNull().default([]),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
  },
  (table) => [
    check('repos_name_nonempty', sql`length(trim(${table.name})) > 0`),
    caseInsensitiveName('idx_repos_name', table.name),
    uniqueIndex('idx_repos_systemTest')
      .on(table.repoType)
      .where(sql`${table.repoType} = 'systemTest'`),
  ],
)

export const memories = pgTable(
  'memories',
  {
    id: id(),
    scope: text('scope').notNull(),
    agentId: integer('agentId'),
    repoId: integer('repoId'),
    content: text('content').notNull(),
    maintainedBy: text('maintainedBy').notNull(),
    createdTaskId: integer('createdTaskId'),
    createdAgentId: integer('createdAgentId'),
    lastUsedTaskId: integer('lastUsedTaskId'),
    usedTaskCount: integer('usedTaskCount').notNull().default(0),
    lastActivatedAt: timestamp('lastActivatedAt').notNull(),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
    deletedAt: timestamp('deletedAt'),
  },
  (table) => [
    check('memories_scope', sql`${table.scope} IN ('agent','repo')`),
    check('memories_owner', sql`(${table.agentId} IS NULL) <> (${table.repoId} IS NULL)`),
    check('memories_usedTaskCount', sql`${table.usedTaskCount} >= 0`),
    index('idx_memories_agentId').on(table.agentId),
    index('idx_memories_repoId').on(table.repoId),
  ],
)

export const memoryReinforces = pgTable(
  'memoryReinforces',
  {
    memoryId: integer('memoryId').notNull(),
    taskId: integer('taskId').notNull(),
    createdAt: timestamp('createdAt').notNull(),
  },
  (table) => [primaryKey({ columns: [table.memoryId, table.taskId] })],
)

export const tasks = pgTable('tasks', {
  id: id(),
  repoId: integer('repoId').notNull(),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  status: text('status').notNull(),
  agentIds: jsonb('agentIds').$type<number[]>().notNull().default([]),
  pausedAgentIds: jsonb('pausedAgentIds').$type<number[]>().notNull().default([]),
  executorAgentId: integer('executorAgentId'),
  reviewerAgentId: integer('reviewerAgentId'),
  lastEventId: integer('lastEventId'),
  relatedIds: jsonb('relatedIds').$type<number[]>().notNull().default([]),
  createdAt: timestamp('createdAt').notNull(),
  updatedAt: timestamp('updatedAt').notNull(),
  closedAt: timestamp('closedAt'),
  isRecurring: boolean('isRecurring').notNull().default(false),
  recurrenceRule: text('recurrenceRule'),
  dtstart: timestamp('dtstart'),
  lastTriggeredAt: timestamp('lastTriggeredAt'),
  recurringAgentIds: jsonb('recurringAgentIds').$type<number[]>().notNull().default([]),
  nextRunAt: timestamp('nextRunAt'),
  workflowStage: text('workflowStage').notNull().default('discussing'),
  privilegedMode: boolean('privilegedMode').notNull().default(false),
  credentialIds: jsonb('credentialIds').$type<number[]>().notNull().default([]),
  referencedRepoIds: jsonb('referencedRepoIds').$type<number[]>().notNull().default([]),
  autoFollowUpEnabled: boolean('autoFollowUpEnabled').notNull().default(false),
  autoFollowUpLastActivityAt: timestamp('autoFollowUpLastActivityAt'),
})

export const taskEvents = pgTable(
  'taskEvents',
  {
    id: id(),
    taskId: integer('taskId').notNull(),
    type: text('type').notNull(),
    authorId: integer('authorId'),
    authorType: text('authorType').notNull(),
    authorTaskId: integer('authorTaskId'),
    createdAt: timestamp('createdAt').notNull(),
    content: text('content'),
    agentChanges: jsonb('agentChanges').$type<unknown>(),
    relatedTaskId: integer('relatedTaskId'),
    workflowAction: text('workflowAction'),
    oldStage: text('oldStage'),
    newStage: text('newStage'),
  },
  (table) => [index('idx_taskEvents_taskId_id').on(table.taskId, table.id)],
)

export const searchOutbox = pgTable(
  'searchOutbox',
  {
    id: id(),
    kind: text('kind').notNull(),
    sourceId: integer('sourceId').notNull(),
    availableAt: timestamp('availableAt').notNull(),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('lastError'),
    createdAt: timestamp('createdAt').notNull(),
  },
  (table) => [
    check('searchOutbox_kind', sql`${table.kind} IN ('task', 'event')`),
    check('searchOutbox_attempts', sql`${table.attempts} >= 0`),
    index('idx_searchOutbox_ready').on(table.availableAt, table.id),
    index('idx_searchOutbox_source').on(table.kind, table.sourceId, table.id),
  ],
)

export const searchRebuilds = pgTable(
  'searchRebuilds',
  {
    id: id(),
    status: text('status').notNull(),
    phase: text('phase'),
    totalTasks: integer('totalTasks').notNull().default(0),
    processedTasks: integer('processedTasks').notNull().default(0),
    indexedDocuments: bigint('indexedDocuments', { mode: 'number' }).notNull().default(0),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
    startedAt: timestamp('startedAt'),
    finishedAt: timestamp('finishedAt'),
    lastError: text('lastError'),
  },
  (table) => [
    check(
      'searchRebuilds_status',
      sql`${table.status} IN ('queued', 'running', 'succeeded', 'failed')`,
    ),
    check(
      'searchRebuilds_phase',
      sql`${table.phase} IS NULL OR ${table.phase} IN ('bulk', 'switch')`,
    ),
    check(
      'searchRebuilds_progress',
      sql`${table.totalTasks} >= 0 AND ${table.processedTasks} >= 0 AND ${table.indexedDocuments} >= 0`,
    ),
    uniqueIndex('idx_searchRebuilds_active')
      .on(sql`(1)`)
      .where(sql`${table.status} IN ('queued', 'running')`),
  ],
)

export const sessions = pgTable(
  'sessions',
  {
    id: id(),
    taskId: integer('taskId').notNull(),
    agentId: integer('agentId').notNull(),
    computerId: integer('computerId').notNull(),
    desiredState: text('desiredState').notNull(),
    desiredReason: text('desiredReason'),
    lastStatus: text('lastStatus'),
    lastStatusAt: timestamp('lastStatusAt'),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
    desiredEndedAt: timestamp('desiredEndedAt'),
  },
  (table) => [
    uniqueIndex('idx_sessions_active_task_agent')
      .on(table.taskId, table.agentId)
      .where(sql`${table.desiredState} = 'active'`),
    index('idx_sessions_computerId').on(table.computerId),
  ],
)

export const acceptanceRuns = pgTable(
  'acceptanceRuns',
  {
    id: id(),
    profile: text('profile').notNull(),
    rounds: integer('rounds').notNull(),
    targets: jsonb('targets').$type<AcceptanceTarget[]>().notNull(),
    status: text('status').notNull(),
    environment: jsonb('environment').$type<AcceptanceEnvironment>().notNull(),
    ownedResources: jsonb('ownedResources').$type<AcceptanceOwnedResources>().notNull(),
    summary: jsonb('summary').$type<AcceptanceSummary>().notNull(),
    cleanup: jsonb('cleanup').$type<AcceptanceCleanup>().notNull(),
    error: jsonb('error').$type<AcceptanceError>(),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
    startedAt: timestamp('startedAt'),
    cancelRequestedAt: timestamp('cancelRequestedAt'),
    cleanupStartedAt: timestamp('cleanupStartedAt'),
    completedAt: timestamp('completedAt'),
    detailPrunedAt: timestamp('detailPrunedAt'),
  },
  (table) => [
    uniqueIndex('idx_acceptanceRuns_single_active')
      .on(sql`(1)`)
      .where(sql`${table.status} IN ('queued','running','cancelling','cleanup_pending')`),
    index('idx_acceptanceRuns_history').on(table.createdAt.desc(), table.id.desc()),
  ],
)

export const acceptanceCases = pgTable(
  'acceptanceCases',
  {
    id: id(),
    runId: integer('runId').notNull(),
    scope: text('scope').notNull(),
    scenario: text('scenario').notNull(),
    status: text('status').notNull(),
    targetIndex: integer('targetIndex'),
    round: integer('round'),
    computerId: integer('computerId'),
    representativeTargetIndex: integer('representativeTargetIndex'),
    prompt: text('prompt').notNull(),
    evidence: jsonb('evidence').$type<unknown>(),
    error: jsonb('error').$type<AcceptanceError>(),
    taskId: integer('taskId'),
    sessionId: integer('sessionId'),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
    startedAt: timestamp('startedAt'),
    completedAt: timestamp('completedAt'),
  },
  (table) => [
    uniqueIndex('idx_acceptanceCases_target_key')
      .on(table.runId, table.targetIndex, table.round, table.scenario)
      .where(sql`${table.scope} = 'target'`),
    uniqueIndex('idx_acceptanceCases_computer_key')
      .on(table.runId, table.computerId, table.scenario)
      .where(sql`${table.scope} = 'computer'`),
    index('idx_acceptanceCases_runId_id').on(table.runId, table.id),
  ],
)

export const attachments = pgTable('attachments', {
  id: text('id').primaryKey(),
  taskId: integer('taskId'),
  filename: text('filename').notNull(),
  extension: text('extension').notNull(),
  mediaType: text('mediaType').notNull(),
  sizeBytes: bigint('sizeBytes', { mode: 'number' }).notNull(),
  createdAt: timestamp('createdAt').notNull(),
})

export const workfiles = pgTable(
  'workfiles',
  {
    id: id(),
    computerId: integer('computerId').notNull(),
    sourceTaskId: integer('sourceTaskId').notNull(),
    sourceAgentId: integer('sourceAgentId').notNull(),
    canonicalPath: text('canonicalPath').notNull(),
    filename: text('filename').notNull(),
    extension: text('extension').notNull(),
    createdAt: timestamp('createdAt').notNull(),
  },
  (table) => [
    index('idx_workfiles_computerId').on(table.computerId),
    index('idx_workfiles_sourceTaskId').on(table.sourceTaskId),
    index('idx_workfiles_sourceAgentId').on(table.sourceAgentId),
  ],
)

export const collections = pgTable(
  'collections',
  {
    id: id(),
    name: text('name').notNull(),
    repoIds: jsonb('repoIds').$type<number[]>().notNull().default([]),
    order: integer('order').notNull().default(0),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
  },
  (table) => [
    check('collections_name_nonempty', sql`length(trim(${table.name})) > 0`),
    caseInsensitiveName('idx_collections_name', table.name),
  ],
)

export const pullRequests = pgTable('pullRequests', {
  id: id(),
  canonicalUrl: text('canonicalUrl').notNull().unique(),
  platform: text('platform').notNull(),
  host: text('host').notNull(),
  repositoryPath: text('repositoryPath').notNull(),
  number: integer('number').notNull(),
  title: text('title').notNull(),
  state: text('state').notNull(),
  author: text('author'),
  isDraft: boolean('isDraft').notNull(),
  headLabel: text('headLabel').notNull(),
  baseLabel: text('baseLabel').notNull(),
  mergeState: text('mergeState').notNull(),
  platformUpdatedAt: timestamp('platformUpdatedAt').notNull(),
  createdAt: timestamp('createdAt').notNull(),
  lastRefreshedAt: timestamp('lastRefreshedAt').notNull(),
})
