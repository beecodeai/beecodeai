import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core'
import type { AuditFields } from '../audit.js'

const id = (name = 'id') => integer(name).primaryKey().generatedByDefaultAsIdentity()
const timestamp = (name: string) => bigint(name, { mode: 'number' })
const bytes = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' })
export const users = pgTable(
  'users',
  {
    id: id(),
    // 登录账号：用户名，或真实邮箱。两种形态都只做 trim + 小写；不带 @ 的按用户名，带 @ 的按邮箱。
    account: text('account').notNull(),
    displayName: text('displayName').notNull(),
    status: text('status').notNull(),
    // 预创建的管理员还没认领时没有密码（null）：不能登录，也不参与密码校验。
    passwordHash: text('passwordHash'),
    isSuperAdmin: boolean('isSuperAdmin').notNull().default(false),
    // 只读演示账号：只能浏览；写操作统一在 Router.dispatch 一处拒绝（server/src/read-only.ts）。
    isReadOnly: boolean('isReadOnly').notNull().default(false),
    // 用户最近一次明确选择的 PR 执行电脑。写入时随 users.updatedAt 一并推进：
    // updatedAt 的口径是「本行任意列最后变更时间」，不特指账号资料/密码/状态变更。
    lastPullRequestComputerId: integer('lastPullRequestComputerId'),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
  },
  (table) => [
    check('users_account_canonical', sql`${table.account} = lower(trim(${table.account}))`),
    check('users_account_length', sql`char_length(${table.account}) BETWEEN 1 AND 254`),
    check(
      'users_displayName_nonempty',
      sql`char_length(trim(${table.displayName})) BETWEEN 1 AND 80`,
    ),
    check('users_status', sql`${table.status} IN ('active', 'disabled')`),
    uniqueIndex('idx_users_account').on(table.account),
  ],
)

export const authSessions = pgTable(
  'authSessions',
  {
    id: id(),
    userId: integer('userId').notNull(),
    tokenHash: bytes('tokenHash').notNull(),
    revokedAt: timestamp('revokedAt'),
    createdAt: timestamp('createdAt').notNull(),
  },
  (table) => [
    uniqueIndex('idx_authSessions_tokenHash').on(table.tokenHash),
    index('idx_authSessions_userId_revokedAt').on(table.userId, table.revokedAt),
  ],
)

/**
 * 程序令牌：一把长期令牌，以 owner 用户的身份调用 Server，署名是令牌自己。
 *
 * 只存最后那段 secret 的摘要（鉴权比对，不解密）和密文（查看时按需解密）；
 * `bcpt` 前缀与 id 都不落库。撤销不删行：历史事件还要显示名字。
 */
export const programTokens = pgTable(
  'programTokens',
  {
    id: id(),
    ownerUserId: integer('ownerUserId').notNull(),
    name: text('name').notNull(),
    secretHash: bytes('secretHash').notNull(),
    secretEnc: text('secretEnc').notNull(),
    createdAt: timestamp('createdAt').notNull(),
    lastUsedAt: timestamp('lastUsedAt'),
    revokedAt: timestamp('revokedAt'),
  },
  (table) => [
    check('programTokens_name_nonempty', sql`length(trim(${table.name})) > 0`),
    check('programTokens_secretEnc', sql`${table.secretEnc} LIKE 'enc:%'`),
    uniqueIndex('idx_programTokens_owner_name')
      .on(table.ownerUserId, sql`lower(${table.name})`)
      .where(sql`${table.revokedAt} IS NULL`),
  ],
)

export const accountActions = pgTable(
  'accountActions',
  {
    id: id(),
    actionType: text('actionType').notNull(),
    account: text('account').notNull(),
    userId: integer('userId'),
    codeHash: bytes('codeHash').notNull(),
    expiresAt: timestamp('expiresAt').notNull(),
    consumedAt: timestamp('consumedAt'),
    revokedAt: timestamp('revokedAt'),
    createdByUserId: integer('createdByUserId').notNull(),
    createdAt: timestamp('createdAt').notNull(),
  },
  (table) => [
    check('accountActions_actionType', sql`${table.actionType} IN ('invite', 'password_reset')`),
    check(
      'accountActions_account_canonical',
      sql`${table.account} = lower(trim(${table.account}))`,
    ),
    check(
      'accountActions_target',
      sql`(${table.actionType} = 'invite' AND ${table.userId} IS NULL) OR (${table.actionType} = 'password_reset' AND ${table.userId} IS NOT NULL)`,
    ),
    uniqueIndex('idx_accountActions_codeHash').on(table.codeHash),
    index('idx_accountActions_account_type').on(table.account, table.actionType),
    index('idx_accountActions_userId_type').on(table.userId, table.actionType),
    index('idx_accountActions_createdAt_id').on(table.createdAt, table.id),
  ],
)

/** 引擎最后一次观测状态：failed 表示 daemon 带回安装错误。 */
export type EngineObservation = 'available' | 'unavailable' | 'failed'

export const computers = pgTable(
  'computers',
  {
    id: id(),
    ownerUserId: integer('ownerUserId').notNull(),
    name: text('name').notNull(),
    enrollmentCode: text('enrollmentCode'),
    enrollmentExpiresAt: timestamp('enrollmentExpiresAt'),
    // 电脑令牌只存 sha256 摘要；NULL = 未注册。
    tokenHash: bytes('tokenHash'),
    instanceId: text('instanceId'),
    platform: text('platform'),
    arch: text('arch'),
    lastReportSeq: bigint('lastReportSeq', { mode: 'number' }).notNull().default(0),
    lastSeenAt: timestamp('lastSeenAt'),
    daemonTargetBuildId: text('daemonTargetBuildId'),
    daemonInstalledBuildId: text('daemonInstalledBuildId'),
    daemonSyncStatus: text('daemonSyncStatus'),
    daemonLastError: text('daemonLastError'),
    daemonLastSyncAt: timestamp('daemonLastSyncAt'),
    // 最近一次自动或手动下发接入器安装计划的时间；自动升级用它保证「每个轮次最多尝试一次」。
    daemonUpgradeAttemptedAt: timestamp('daemonUpgradeAttemptedAt'),
    // 最后一次 computer/runtimeInfo（manage 视图）观测到的引擎状态映射，只服务 checkup 的 blockedBy。
    lastEngineStatesJson: jsonb('lastEngineStatesJson').$type<Record<string, EngineObservation>>(),
    // 最后一次模型检测（modelProvider/selfTest 或 computer/runtimeProbe）的结果，同样只服务 checkup。
    lastModelTestStatus: text('lastModelTestStatus'),
    deletedAt: timestamp('deletedAt'),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
  },
  (table) => [
    check('computers_name_nonempty', sql`length(trim(${table.name})) > 0`),
    check('computers_lastReportSeq', sql`${table.lastReportSeq} >= 0`),
    check(
      'computers_daemonSyncStatus',
      sql`${table.daemonSyncStatus} IS NULL OR ${table.daemonSyncStatus} IN ('ok','installing','failed')`,
    ),
    check(
      'computers_lastModelTestStatus',
      sql`${table.lastModelTestStatus} IS NULL OR ${table.lastModelTestStatus} IN ('success','failed')`,
    ),
    check(
      'computers_enrollment_pair',
      sql`(${table.enrollmentCode} IS NULL) = (${table.enrollmentExpiresAt} IS NULL)`,
    ),
    check(
      'computers_enrollmentCode',
      sql`${table.enrollmentCode} IS NULL OR ${table.enrollmentCode} LIKE 'enc:%' OR ${table.enrollmentCode} ~ '^[A-Za-z0-9_-]{12}$'`,
    ),
    check(
      'computers_tokenHash',
      sql`${table.tokenHash} IS NULL OR octet_length(${table.tokenHash}) = 32`,
    ),
    uniqueIndex('idx_computers_active_name')
      .on(sql`lower(${table.name})`)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
)

export const modelProviders = pgTable(
  'modelProviders',
  {
    id: id(),
    ownerUserId: integer('ownerUserId').notNull(),
    name: text('name').notNull(),
    apiKey: text('apiKey').notNull().default(''),
    anthropicUrl: text('anthropicUrl'),
    openaiUrl: text('openaiUrl'),
    geminiUrl: text('geminiUrl'),
    isSupportResponsesApi: boolean('isSupportResponsesApi').notNull().default(false),
    models: jsonb('models').$type<Array<{ id: string }>>().notNull().default([]),
    order: integer('order'),
    deletedAt: timestamp('deletedAt'),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
  },
  (table) => [
    check('modelProviders_name_nonempty', sql`length(trim(${table.name})) > 0`),
    uniqueIndex('idx_modelProviders_owner_name')
      .on(table.ownerUserId, sql`lower(${table.name})`)
      .where(sql`${table.deletedAt} IS NULL`),
    index('idx_modelProviders_ownerUserId').on(table.ownerUserId),
  ],
)

// 凭证归属恰好一个：ownerUserId（个人）/ teamId（团队）/ taskId（任务临时）。
export const credentials = pgTable(
  'credentials',
  {
    id: id(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    instructions: text('instructions').notNull().default(''),
    envText: text('envText').notNull().default(''),
    ownerUserId: integer('ownerUserId'),
    teamId: integer('teamId'),
    taskId: integer('taskId'),
    autoMaterialize: boolean('autoMaterialize').notNull().default(false),
    createdByUserId: integer('createdByUserId'),
    deletedAt: timestamp('deletedAt'),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
  },
  (table) => [
    check('credentials_name_nonempty', sql`length(trim(${table.name})) > 0`),
    check(
      'credentials_owner_exactly_one',
      sql`(${table.ownerUserId} IS NOT NULL)::int + (${table.teamId} IS NOT NULL)::int + (${table.taskId} IS NOT NULL)::int = 1`,
    ),
    check(
      'credentials_auto_team',
      sql`${table.autoMaterialize} = false OR ${table.teamId} IS NOT NULL`,
    ),
    uniqueIndex('idx_credentials_owner_name')
      .on(table.ownerUserId, sql`lower(${table.name})`)
      .where(sql`${table.ownerUserId} IS NOT NULL AND ${table.deletedAt} IS NULL`),
    uniqueIndex('idx_credentials_team_name')
      .on(table.teamId, sql`lower(${table.name})`)
      .where(sql`${table.teamId} IS NOT NULL AND ${table.deletedAt} IS NULL`),
    index('idx_credentials_teamId').on(table.teamId),
    index('idx_credentials_ownerUserId').on(table.ownerUserId),
    index('idx_credentials_createdByUserId').on(table.createdByUserId),
    index('idx_credentials_taskId').on(table.taskId),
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
    modelId: text('modelId'),
    modelApi: text('modelApi'),
    reasoningEffort: text('reasoningEffort'),
    toolsMode: text('toolsMode'),
    /** null = 未显式设置，由应用/引擎默认；不设 DB 默认/check（不同引擎默认值不同）。 */
    contextCompactionPercent: integer('contextCompactionPercent'),
    order: integer('order'),
    deletedAt: timestamp('deletedAt'),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
  },
  (table) => [
    check('agents_name_nonempty', sql`length(trim(${table.name})) > 0`),
    check(
      'agents_modelApi',
      sql`${table.modelApi} IS NULL OR ${table.modelApi} IN ('anthropic.messages', 'openai.chat', 'google.generative-ai', 'openai.responses')`,
    ),
    check(
      'agents_toolsMode',
      sql`${table.toolsMode} IS NULL OR ${table.toolsMode} IN ('native', 'ptc', 'codemode')`,
    ),
    uniqueIndex('idx_agents_active_name')
      .on(sql`lower(${table.name})`)
      .where(sql`${table.deletedAt} IS NULL`),
    index('idx_agents_computerId').on(table.computerId),
  ],
)

// 团队：业务与权限的唯一实体。owner 是唯一治理者；成员表只存非 owner 成员。
export const teams = pgTable(
  'teams',
  {
    id: id(),
    ownerUserId: integer('ownerUserId').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    // Agent 编制（正整数数组，应用层去重 + 确定性升序）
    agentIds: jsonb('agentIds').$type<number[]>().notNull().default([]),
    // 团队 ↔ Gitea 团队映射：giteaTeamId 是唯一锚点，name 是 Gitea 当前真实名
    giteaTeamId: integer('giteaTeamId'),
    giteaTeamName: text('giteaTeamName'),
    // 最近一次 Gitea 同步失败（脱敏）；null = 无失败
    giteaSyncError: text('giteaSyncError'),
    // 每个部署最多一个隐藏自检团队；对任何 actor 不可见，自检按 id 直取
    isSystem: boolean('isSystem').notNull().default(false),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
    deletedAt: timestamp('deletedAt'),
  },
  (table) => [
    check('teams_name_length', sql`char_length(trim(${table.name})) BETWEEN 1 AND 80`),
    check(
      'teams_agentIds_shape',
      sql`jsonb_typeof(${table.agentIds}) = 'array' AND NOT jsonb_path_exists(${table.agentIds}, '$[*] ? (@.type() != "number" || @ <= 0 || @ != @.floor())')`,
    ),
    // per-owner 唯一；同时覆盖按 owner 的可见集查询，不再单独建 owner 索引
    uniqueIndex('idx_teams_owner_name')
      .on(table.ownerUserId, sql`lower(${table.name})`)
      .where(sql`${table.deletedAt} IS NULL`),
    uniqueIndex('idx_teams_system').on(table.isSystem).where(sql`${table.isSystem}`),
    uniqueIndex('idx_teams_giteaTeamId')
      .on(table.giteaTeamId)
      .where(sql`${table.giteaTeamId} IS NOT NULL`),
    check(
      'teams_gitea_pair',
      sql`(${table.giteaTeamId} IS NULL) = (${table.giteaTeamName} IS NULL)`,
    ),
  ],
)

export const teamMembers = pgTable(
  'teamMembers',
  {
    id: id(),
    teamId: integer('teamId').notNull(),
    userId: integer('userId').notNull(),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
  },
  (table) => [
    uniqueIndex('idx_teamMembers_team_user').on(table.teamId, table.userId),
    index('idx_teamMembers_userId').on(table.userId),
  ],
)

export const repos = pgTable(
  'repos',
  {
    id: id(),
    // 代码库必须属于一个团队；权限只按团队判定
    teamId: integer('teamId').notNull(),
    name: text('name').notNull(),
    repoType: text('repoType').notNull(),
    computerId: integer('computerId'),
    gitUrl: text('gitUrl'),
    branch: text('branch'),
    // 内置 Gitea 映射：giteaRepoId/Name 成对；gitUrl 由 name 派生
    giteaRepoId: integer('giteaRepoId'),
    giteaRepoName: text('giteaRepoName'),
    giteaSyncError: text('giteaSyncError'),
    localPath: text('localPath'),
    description: text('description'),
    subdirectory: text('subdirectory'),
    allowInitScript: boolean('allowInitScript').notNull().default(false),
    initSh: text('initSh'),
    workdirCacheJson: text('workdirCacheJson'),
    // 全局置顶（团队共享，不再 per-user）；null = 未置顶
    pinnedAt: timestamp('pinnedAt'),
    // 归档时间；null = 使用中。归档后不能新建任务，列表排在最后
    archivedAt: timestamp('archivedAt'),
    deletedAt: timestamp('deletedAt'),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
  },
  (table) => [
    check('repos_name_nonempty', sql`length(trim(${table.name})) > 0`),
    check(
      'repos_git_no_computer',
      sql`${table.repoType} NOT IN ('git','builtin_gitea') OR ${table.computerId} IS NULL`,
    ),
    check('repos_repoType', sql`${table.repoType} IN ('git','builtin_gitea','local_path','empty')`),
    check(
      'repos_gitea_pair',
      sql`(${table.giteaRepoId} IS NULL) = (${table.giteaRepoName} IS NULL)`,
    ),
    // 可用性只看 gitUrl：非空时必须已锚定到真实 Gitea 仓库和分支
    check(
      'repos_builtin_giturl_fields',
      sql`${table.repoType} <> 'builtin_gitea' OR ${table.gitUrl} IS NULL OR (${table.giteaRepoId} IS NOT NULL AND ${table.giteaRepoName} IS NOT NULL AND ${table.branch} IS NOT NULL)`,
    ),
    // 同步错误只属于 builtin_gitea；其他类型不得携带
    check(
      'repos_gitea_sync_error',
      sql`${table.repoType} = 'builtin_gitea' OR ${table.giteaSyncError} IS NULL`,
    ),
    index('idx_repos_teamId_deletedAt').on(table.teamId, table.deletedAt),
    uniqueIndex('idx_repos_active_name')
      .on(table.teamId, sql`lower(${table.name})`)
      .where(sql`${table.deletedAt} IS NULL`),
    uniqueIndex('idx_repos_giteaRepoId')
      .on(table.giteaRepoId)
      .where(sql`${table.giteaRepoId} IS NOT NULL`),
  ],
)

// 记忆机制：一张表三种 kind；scope 为负责人（user）/ 团队（team）两层，status 按 kind 取值。
export const memoryEntries = pgTable(
  'memoryEntries',
  {
    id: id(),
    kind: text('kind').notNull(),
    parentId: integer('parentId'),
    status: text('status'),
    scope: text('scope'),
    teamId: integer('teamId'),
    userId: integer('userId'),
    content: text('content').notNull(),
    background: text('background').notNull(),
    exposition: text('exposition').notNull(),
    tokenCount: integer('tokenCount').notNull(),
    sourceEventId: integer('sourceEventId').notNull(),
    sourceTaskId: integer('sourceTaskId').notNull(),
    sourceText: text('sourceText').notNull(),
    sourceUserId: integer('sourceUserId').notNull(),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
    deletedAt: timestamp('deletedAt'),
    deletedByUserId: integer('deletedByUserId'),
    // 召回标记：仅观察数据，不参与容量淘汰。被外部任务（sourceTaskId 之外）用 mention://memory 引用过。
    firstRecalledAt: timestamp('firstRecalledAt'),
    firstRecalledTaskId: integer('firstRecalledTaskId'),
    lastRecalledAt: timestamp('lastRecalledAt'),
    lastRecalledTaskId: integer('lastRecalledTaskId'),
    // 被负责人 confirm 的提案（正文或 .md 附件）引用过几次；只参与自己的价值分，最多计 5 次。
    confirmedProposalCitationCount: integer('confirmedProposalCitationCount').notNull().default(0),
    // 最近一次计入引用的提案事件；同一提案重复 confirm 不重复计。
    lastConfirmedProposalEventId: integer('lastConfirmedProposalEventId'),
  },
  (table) => [
    check('memoryEntries_kind', sql`${table.kind} IN ('quote','reinforce','forgot')`),
    check(
      'memoryEntries_status',
      sql`${table.status} IS NULL OR ${table.status} IN ('draft','unverified','verified','forgotten','active')`,
    ),
    check('memoryEntries_scope', sql`${table.scope} IS NULL OR ${table.scope} IN ('team','user')`),
    check(
      'memoryEntries_shape',
      sql`
        (${table.kind} = 'quote' AND ${table.parentId} IS NULL AND ${table.status} IS NOT NULL AND ${table.scope} IS NOT NULL
          AND ((${table.scope} = 'team' AND ${table.teamId} IS NOT NULL AND ${table.userId} IS NULL)
            OR (${table.scope} = 'user' AND ${table.userId} IS NOT NULL AND ${table.teamId} IS NULL)))
        OR (${table.kind} = 'reinforce' AND ${table.parentId} IS NOT NULL AND ${table.status} IN ('draft','active','forgotten')
          AND ${table.scope} IS NOT NULL
          AND ((${table.scope} = 'team' AND ${table.teamId} IS NOT NULL AND ${table.userId} IS NULL)
            OR (${table.scope} = 'user' AND ${table.userId} IS NOT NULL AND ${table.teamId} IS NULL)))
        OR (${table.kind} = 'forgot' AND ${table.parentId} IS NOT NULL AND ${table.status} IN ('draft','active')
          AND ${table.scope} IS NOT NULL
          AND ((${table.scope} = 'team' AND ${table.teamId} IS NOT NULL AND ${table.userId} IS NULL)
            OR (${table.scope} = 'user' AND ${table.userId} IS NOT NULL AND ${table.teamId} IS NULL)))
      `,
    ),
    check(
      'memoryEntries_deleted',
      sql`
        (${table.deletedAt} IS NULL AND ${table.deletedByUserId} IS NULL)
        OR (${table.deletedAt} IS NOT NULL AND ${table.deletedByUserId} IS NOT NULL)
      `,
    ),
    uniqueIndex('idx_memoryEntries_quote_event_text')
      .on(table.sourceEventId, table.sourceText)
      .where(
        sql`${table.kind} = 'quote' AND ${table.deletedAt} IS NULL AND ${table.status} <> 'forgotten'`,
      ),
    uniqueIndex('idx_memoryEntries_child_event')
      .on(table.sourceEventId, table.parentId)
      .where(sql`${table.kind} IN ('reinforce','forgot') AND ${table.deletedAt} IS NULL`),
    uniqueIndex('idx_memoryEntries_reinforce_task')
      .on(table.parentId, table.sourceTaskId)
      .where(
        sql`${table.kind} = 'reinforce' AND ${table.deletedAt} IS NULL AND ${table.status} <> 'forgotten'`,
      ),
    uniqueIndex('idx_memoryEntries_forgot_once')
      .on(table.parentId)
      .where(sql`${table.kind} = 'forgot' AND ${table.deletedAt} IS NULL`),
    index('idx_memoryEntries_team')
      .on(table.scope, table.teamId, table.status)
      .where(sql`${table.deletedAt} IS NULL`),
    index('idx_memoryEntries_user')
      .on(table.scope, table.userId, table.status)
      .where(sql`${table.deletedAt} IS NULL`),
    index('idx_memoryEntries_parent').on(table.parentId),
  ],
)

export const tasks = pgTable(
  'tasks',
  {
    id: id(),
    // 任务必须属于一个代码库；团队由代码库推导并同步保存。
    repoId: integer('repoId').notNull(),
    teamId: integer('teamId').notNull(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    status: text('status').notNull(),
    agentIds: jsonb('agentIds').$type<number[]>().notNull().default([]),
    pausedAgentIds: jsonb('pausedAgentIds').$type<number[]>().notNull().default([]),
    // 任务职责：executor 实施 / reviewer 审查，指向 Agent，可同一 Agent；与成员运行状态解耦
    // （Agent 即使处于 pausedAgentIds 仍可继续担任职责，恢复后无需重新分配）。
    // 成员/职责变更统一经 comment/create 的 agentChanges 提交，这里只是当前职责快照，
    // 不建全局 team / 成员关系表。
    executorAgentId: integer('executorAgentId'),
    reviewerAgentId: integer('reviewerAgentId'),
    // 负责人（单人、可空，Human）；修改写字段 + recordTaskChange('updated')，不写 Task Event。
    ownerUserId: integer('ownerUserId'),
    // 创建人；Agent 创建时取其 Computer 的 ownerUserId。
    createdByUserId: integer('createdByUserId'),
    lastEventId: integer('lastEventId'),
    relatedIds: jsonb('relatedIds').$type<number[]>().notNull().default([]),
    parentTaskId: integer('parentTaskId'),
    // Agent 建任务锚定的触发事件（评论等）；用户/系统创建为 null。
    sourceEventId: integer('sourceEventId'),
    // 外部对象键（幂等 + 来源）：不一定是 URL，原样存。
    externalSourceKey: text('externalSourceKey'),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
    closedAt: timestamp('closedAt'),
    isRecurring: boolean('isRecurring').notNull().default(false),
    // 重复任务系列 ID：等于该系列第一个实例的任务 ID；普通任务为 null。
    // 同一系列的每个实例（含已关闭的历史实例）共享这个值，用于一步定位最新实例。
    recurringSeriesId: integer('recurringSeriesId'),
    recurrenceRule: text('recurrenceRule'),
    dtstart: timestamp('dtstart'),
    // 任务时区（IANA）：规则里的周几/几号/几点按这个时区的墙上时间解释；dtstart/nextRunAt 仍是 UTC。
    timezone: text('timezone').notNull(),
    lastTriggeredAt: timestamp('lastTriggeredAt'),
    recurringAgentIds: jsonb('recurringAgentIds').$type<number[]>().notNull().default([]),
    nextRunAt: timestamp('nextRunAt'),
    workflowStage: text('workflowStage').notNull().default('discussing'),
    privilegedMode: boolean('privilegedMode').notNull().default(false),
    credentialIds: jsonb('credentialIds').$type<number[]>().notNull().default([]),
    referencedRepoIds: jsonb('referencedRepoIds').$type<number[]>().notNull().default([]),
    autoFollowUpEnabled: boolean('autoFollowUpEnabled').notNull().default(false),
    autoFollowUpLastActivityAt: timestamp('autoFollowUpLastActivityAt'),
  },
  (table) => [
    index('idx_tasks_status_updated_id').on(table.status, table.updatedAt, table.id),
    index('idx_tasks_repo_status_updated_id').on(
      table.repoId,
      table.status,
      table.updatedAt,
      table.id,
    ),
    index('idx_tasks_teamId_status_updated_id').on(
      table.teamId,
      table.status,
      table.updatedAt,
      table.id,
    ),
    index('idx_tasks_parentTaskId').on(table.parentTaskId),
    // 按系列取最新实例：recurringSeriesId 等值 + id 倒序。
    index('idx_tasks_recurringSeriesId_id')
      .on(table.recurringSeriesId, table.id)
      .where(sql`${table.recurringSeriesId} IS NOT NULL`),
    // 外部对象键（幂等 + 来源）：不一定是 URL，原样存。
    uniqueIndex('idx_tasks_repo_externalSourceKey')
      .on(table.repoId, table.externalSourceKey)
      .where(sql`${table.externalSourceKey} IS NOT NULL`),
  ],
)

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
    // 指向被回复的事件：轻回复、回复评论、审查退回都会写。
    reactionToEventId: integer('reactionToEventId'),
    // 外部对象键（评论/轻回复/流程动作的幂等键）；系统事件与 task_created 不写。
    externalSourceKey: text('externalSourceKey'),
    // 署名：这条事件由哪把程序令牌写入（人工写入为 null）。授权身份仍是 authorId 的用户。
    programTokenId: integer('programTokenId'),
  },
  (table) => [
    index('idx_taskEvents_taskId_id').on(table.taskId, table.id),
    uniqueIndex('idx_taskEvents_task_externalSourceKey')
      .on(table.taskId, table.externalSourceKey)
      .where(sql`${table.externalSourceKey} IS NOT NULL`),
  ],
)

export const taskUserStates = pgTable(
  'taskUserStates',
  {
    id: id(),
    userId: integer('userId').notNull(),
    taskId: integer('taskId').notNull(),
    lastReadEventId: integer('lastReadEventId').notNull().default(0),
    // 本用户置顶时间；null = 未置顶。
    pinnedAt: timestamp('pinnedAt'),
    // 关注动态；创建人/负责人/被直接 @ 自动 true。
    watching: boolean('watching').notNull().default(false),
    // 最近一次「直接 @ 我」的 event id；与 lastReadEventId 比较判 @。
    lastMentionEventId: integer('lastMentionEventId'),
    updatedAt: timestamp('updatedAt').notNull(),
  },
  (table) => [uniqueIndex('idx_taskUserStates_user_task').on(table.userId, table.taskId)],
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
    check('searchOutbox_kind', sql`${table.kind} IN ('task', 'event', 'attachment')`),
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
    // 该次重建"当时"的索引名：换配置后仍按各自操作行清理 ${indexName}_build_* 孤儿索引。
    // 索引名契约上限 120（见 server-config），列宽与契约同宽。
    indexName: varchar('indexName', { length: 120 }).notNull(),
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
    // 事件归属（写一次不变）：任务拥有过会话后禁止更换团队/代码库，电脑 owner 也只在建电脑时写入。
    // 只服务 WS 全局事件的可见性判定；读权限仍以 tasks.teamId / computers.ownerUserId 为准。
    teamId: integer('teamId').notNull(),
    ownerUserId: integer('ownerUserId').notNull(),
    repoId: integer('repoId').notNull(),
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
    index('idx_sessions_task_created_id').on(table.taskId, table.createdAt, table.id),
    index('idx_sessions_task_agent_created_id').on(
      table.taskId,
      table.agentId,
      table.createdAt,
      table.id,
    ),
  ],
)

export const attachments = pgTable(
  'attachments',
  {
    id: id(),
    taskId: integer('taskId'),
    // 上传者（Human=userId；Agent=其 Computer owner）；行级审计字段与 tasks.createdByUserId 同款。
    createdByUserId: integer('createdByUserId'),
    filename: text('filename').notNull(),
    extension: text('extension').notNull(),
    sizeBytes: bigint('sizeBytes', { mode: 'number' }).notNull(),
    // 内容 SHA-256 摘要：带 taskId 的上传按 (taskId, contentHash, filename) 复用已有行。
    // NULL = 该列上线前的历史行（不回填），不参与复用。
    contentHash: bytes('contentHash'),
    createdAt: timestamp('createdAt').notNull(),
  },
  (table) => [index('idx_attachments_taskId').on(table.taskId)],
)

export const workfiles = pgTable(
  'workfiles',
  {
    id: id(),
    computerId: integer('computerId').notNull(),
    sourceTaskId: integer('sourceTaskId').notNull(),
    sourceAgentId: integer('sourceAgentId').notNull(),
    // 上传人（Human=userId；Agent=其 Computer owner，和 attachments.createdByUserId 同款）。
    // 旧行为 null（45208 之前没有这列，也不回填）。
    createdByUserId: integer('createdByUserId'),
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

// 运行时远程配置：单键一行。清除覆盖 = 删行（无 deletedAt），故 value 必非空。
// key 是主键（被索引）且即环境变量名，长度承重 ⇒ varchar(120)；value 是任意值（URL/密钥）⇒ text。
export const serverConfigs = pgTable('serverConfigs', {
  key: varchar('key', { length: 120 }).primaryKey(),
  value: text('value').notNull(),
  updatedAt: timestamp('updatedAt').notNull(),
  updatedByUserId: integer('updatedByUserId').notNull(),
})

export const auditEvents = pgTable(
  'auditEvents',
  {
    id: id(),
    createdAt: timestamp('createdAt').notNull(),
    // user: 本人；agent: 其 Computer owner；anonymous: 无法解析身份（如登录失败未命中用户）
    actorType: text('actorType').notNull(),
    actorUserId: integer('actorUserId'),
    actorAgentId: integer('actorAgentId'),
    actorTaskId: integer('actorTaskId'),
    // 由程序令牌执行时记录令牌 id；actorType 仍是 user（授权身份是 owner 用户）。
    actorProgramTokenId: integer('actorProgramTokenId'),
    actorName: text('actorName'), // 事件时操作人名称快照
    action: text('action').notNull(), // = RPC method
    targetType: text('targetType').notNull(),
    targetId: text('targetId'), // 成功变更必有；失败事件可为空
    targetName: text('targetName'), // 事件时对象名称快照
    outcome: text('outcome').notNull().default('success'),
    errorCode: text('errorCode'), // 失败时 = 现有错误响应 code
    errorMessage: text('errorMessage'), // 失败时 = 现有错误响应 message（源头已安全化；入库截断 200）
    sourceIp: text('sourceIp'), // 归一化对端 IP
    before: jsonb('before').$type<AuditFields | null>(),
    after: jsonb('after').$type<AuditFields | null>(),
    requestId: text('requestId'),
  },
  (table) => [
    check(
      'auditEvents_actor',
      sql`(${table.actorType} = 'user' AND ${table.actorUserId} IS NOT NULL AND ${table.actorAgentId} IS NULL) OR (${table.actorType} = 'agent' AND ${table.actorAgentId} IS NOT NULL AND ${table.actorUserId} IS NOT NULL) OR (${table.actorType} = 'anonymous' AND ${table.actorUserId} IS NULL AND ${table.actorAgentId} IS NULL)`,
    ),
    check('auditEvents_outcome', sql`${table.outcome} IN ('success', 'failure')`),
    index('idx_auditEvents_createdAt_id').on(table.createdAt, table.id),
    index('idx_auditEvents_actorUser_createdAt_id').on(
      table.actorUserId,
      table.createdAt,
      table.id,
    ),
    index('idx_auditEvents_actorAgent_createdAt_id').on(
      table.actorAgentId,
      table.createdAt,
      table.id,
    ),
    index('idx_auditEvents_target_createdAt_id').on(
      table.targetType,
      table.targetId,
      table.createdAt,
      table.id,
    ),
    index('idx_auditEvents_action_createdAt_id').on(table.action, table.createdAt, table.id),
    index('idx_auditEvents_credentialTask_createdAt_id')
      .on(table.actorTaskId, table.createdAt, table.id)
      .where(sql`${table.action} = 'daemon/credential/materialize'`),
    index('idx_auditEvents_requestId').on(table.requestId),
    uniqueIndex('idx_auditEvents_providerMaterialize_dedupe')
      .on(table.actorAgentId, table.targetType, table.targetId)
      .where(sql`${table.action} = 'daemon/provider/materialize' AND ${table.outcome} = 'success'`),
  ],
)

/**
 * Gitea 同步待办：产品侧动作已提交、Gitea 侧尚未落地的唯一持久队列。
 *
 * 只装「自动能收敛成功」的工作：撤权、删库收尾、建仓重试。
 * 不能自动收敛的（Gitea 仓库已被删、重建要人决定）不入队，错误留在对象自己身上。
 * revision 是 CAS 依据：执行期间有新动作登记时，旧执行不能覆盖/删除新工作。
 */
export const giteaSyncOutbox = pgTable(
  'giteaSyncOutbox',
  {
    id: id(),
    targetKind: text('targetKind').notNull(),
    targetId: integer('targetId').notNull(),
    revision: integer('revision').notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
    availableAt: timestamp('availableAt').notNull(),
    lastError: text('lastError'),
    createdAt: timestamp('createdAt').notNull(),
    updatedAt: timestamp('updatedAt').notNull(),
  },
  (table) => [
    check(
      'giteaSyncOutbox_targetKind',
      sql`${table.targetKind} IN ('user', 'computer', 'team', 'repo')`,
    ),
    uniqueIndex('idx_giteaSyncOutbox_target').on(table.targetKind, table.targetId),
    index('idx_giteaSyncOutbox_due').on(table.availableAt, table.id),
  ],
)

/**
 * 云端 checkup 下发的服务端视图暂存：单行（id=1），每次成功上报整体替换。
 *
 * 与 serverConfigs 分开：那张表是用户可编辑、加密、需审计的运行时配置；
 * 这里是机器写入的云端状态，没有人工编辑、审计、回显需求。
 * 不建历史：发布与回滚在站点 manifestVersions，server 只保留最后一次。
 */
export const cloudManifest = pgTable('cloudManifest', {
  id: integer('id').primaryKey(),
  body: jsonb('body').notNull(),
  updatedAt: timestamp('updatedAt').notNull(),
})
