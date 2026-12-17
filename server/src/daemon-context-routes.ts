import { and, asc, desc, eq, gt, inArray, isNull, lte } from 'drizzle-orm'
import { z } from 'zod'
import { type AuditActor, recordAuditStandalone } from './audit.js'
import {
  IdSchema,
  numberArray,
  parse,
  type Register,
  repoRow,
  sql,
  taskRow,
} from './business-shared.js'
import { recordSessionChange } from './committed-changes.js'
import { assertSessionComputer } from './computer-principal.js'
import {
  CREDENTIAL_NOT_DECLARED_MESSAGE,
  type CredentialAccessReason,
  judgeCredentialAccess,
} from './credential-access.js'
import { buildCredentialCatalog, parseEnvKeys } from './credential-catalog.js'
import { type SessionAuthority, sessionAuthority } from './daemon-authority.js'
import {
  agents,
  computers,
  credentialFiles,
  credentials,
  modelProviders,
  programTokens,
  repos,
  sessions,
  taskEvents,
  tasks,
  teams,
  users,
  workfiles,
} from './db/schema.js'
import { gitIdentityForComputerOwner } from './device-git-identity.js'
import { extractMentions } from './markdown-mentions.js'
import { isPrivilegedExecutorByTask } from './privileged-executor.js'
import { resolveRepoReadActorForUser } from './repo-visibility.js'
import { canActorReadCredential } from './resource-access.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { SECRET_AAD } from './secret-fields.js'
import { renderSessionMemory } from './services/memory-entry-read.js'
import { planSessionTargetInTransaction } from './session-planner.js'
import { taskCreatedContentRow, taskEventRow } from './task-events.js'
import { openChildTasks } from './task-parent.js'
import { taskRepoNotDeleted } from './task-visibility.js'
import { createWorkfileRef, parseWorkfileRef, workfileLocationMatches } from './workfile-ref.js'

function agentAuditActor(authority: SessionAuthority): AuditActor {
  return {
    type: 'agent',
    agentId: Number(authority.agent.id),
    ownerUserId: Number(authority.computer.ownerUserId),
    taskId: Number(authority.task.id),
    name: String(authority.agent.name),
  }
}

function collectAgentIdsFromChanges(value: unknown, into: Set<number>): void {
  if (!Array.isArray(value)) return
  for (const change of value) {
    if (!change || typeof change !== 'object') continue
    const row = change as Record<string, unknown>
    for (const key of ['agentId', 'fromAgentId', 'toAgentId']) {
      const id = row[key]
      if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) into.add(id)
    }
  }
}

const catchUp: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      sessionId: IdSchema,
      afterEventId: z.number().int().min(0),
      limit: z.number().int().min(1).max(500),
    }),
    raw,
  )
  const db = sql(ctx)
  await assertSessionComputer(ctx, p.sessionId)
  const authority = await sessionAuthority(db, p.sessionId)
  const taskId = Number(authority.task.id)
  return db.transaction(async (tx) => {
    const [task] = await tx
      .select({
        lastEventId: tasks.lastEventId,
        description: tasks.description,
        status: tasks.status,
        agentIds: tasks.agentIds,
        pausedAgentIds: tasks.pausedAgentIds,
        executorAgentId: tasks.executorAgentId,
        reviewerAgentId: tasks.reviewerAgentId,
        ownerUserId: tasks.ownerUserId,
        createdByUserId: tasks.createdByUserId,
      })
      .from(tasks)
      .where(eq(tasks.id, taskId))
    if (!task) throw new RpcError('InternalError', 'Canonical session relationship is broken')
    const watermark = task.lastEventId ?? 0
    const rows = await tx
      .select()
      .from(taskEvents)
      .where(
        and(
          eq(taskEvents.taskId, taskId),
          gt(taskEvents.id, p.afterEventId),
          lte(taskEvents.id, watermark),
        ),
      )
      .orderBy(asc(taskEvents.id))
      .limit(p.limit + 1)
    const items = rows
      .slice(0, p.limit)
      .map((row) => taskEventRow(taskCreatedContentRow(row, task.description)))
    const agentIds = new Set<number>([...task.agentIds, ...task.pausedAgentIds])
    if (task.executorAgentId !== null) agentIds.add(task.executorAgentId)
    if (task.reviewerAgentId !== null) agentIds.add(task.reviewerAgentId)
    for (const item of items) {
      if (item.authorType === 'agent' && typeof item.authorId === 'number')
        agentIds.add(item.authorId)
      collectAgentIdsFromChanges(item.changes ?? item.agentChanges, agentIds)
      if (typeof item.content === 'string') {
        for (const agentId of extractMentions(item.content).agentIds) agentIds.add(agentId)
      }
    }
    const identities =
      agentIds.size === 0
        ? []
        : await tx
            .select({ id: agents.id, name: agents.name })
            .from(agents)
            .innerJoin(computers, eq(computers.id, agents.computerId))
            .where(
              and(
                inArray(agents.id, [...agentIds]),
                isNull(agents.deletedAt),
                isNull(computers.deletedAt),
              ),
            )
    // 本批 user 作者名：author 标记需要按 authorId 取名；owner/creator 只返回 ID 供标记判定
    const humanAuthorIds = new Set(
      items
        .filter((item) => item.authorType === 'user' && typeof item.authorId === 'number')
        .map((item) => Number(item.authorId)),
    )
    const userIdentities =
      humanAuthorIds.size === 0
        ? []
        : await tx
            .select({ id: users.id, name: users.displayName })
            .from(users)
            .where(inArray(users.id, [...humanAuthorIds]))
    const foundIds = new Set(identities.map((identity) => identity.id))
    const missingIds = [...agentIds].filter((agentId) => !foundIds.has(agentId))
    if (missingIds.length > 0) {
      console.warn(
        JSON.stringify({
          level: 'warn',
          component: 'daemon-context',
          kind: 'task-event-agent-name-missing',
          taskId,
          sessionId: p.sessionId,
          missingCount: missingIds.length,
          agentIds: missingIds.slice(0, 20),
        }),
      )
    }
    // 本批事件引用到的其他任务：tasks_linked/child_event 的关联任务，以及跨任务 Agent 作者的来源任务。
    // 投递侧要标题来渲染 [标题](mention://task/<id>)；只给 id 没有信息量。
    const referencedTaskIds = new Set<number>()
    for (const item of items) {
      if (item.type === 'tasks_linked' || item.type === 'child_event') {
        const relatedTaskId = item.relatedTaskId
        if (typeof relatedTaskId === 'number' && relatedTaskId !== taskId)
          referencedTaskIds.add(relatedTaskId)
      }
      if (
        item.authorType === 'agent' &&
        typeof item.authorTaskId === 'number' &&
        item.authorTaskId !== taskId
      )
        referencedTaskIds.add(item.authorTaskId)
    }
    const taskIdentities =
      referencedTaskIds.size === 0
        ? []
        : await tx
            .select({ id: tasks.id, title: tasks.title })
            .from(tasks)
            .where(and(inArray(tasks.id, [...referencedTaskIds]), taskRepoNotDeleted(tx)))
    // 程序令牌作者名（含已撤销）：和 user/agent 身份一起下发，formatter 不串名字表。
    const programTokenIdSet = new Set<number>()
    for (const item of items)
      if (item.authorType === 'programToken' && typeof item.authorId === 'number')
        programTokenIdSet.add(item.authorId)
    const programTokenIdentities =
      programTokenIdSet.size === 0
        ? []
        : await tx
            .select({ id: programTokens.id, name: programTokens.name })
            .from(programTokens)
            .where(inArray(programTokens.id, [...programTokenIdSet]))
    // 大文件元数据（任务 45208）：只下发「本任务 + 本机电脑 + 任务未关闭」的 ref → 路径。
    // 旧 daemon 忽略这个可选字段；旧 Server 不下发时新 daemon 按空处理。
    const workfileRefs = new Set<string>()
    for (const item of items)
      if (typeof item.content === 'string')
        for (const ref of extractMentions(item.content).workfileRefs) workfileRefs.add(ref)
    const workfileLocations = new Map<string, ReturnType<typeof parseWorkfileRef>>()
    for (const ref of workfileRefs) {
      try {
        workfileLocations.set(ref, parseWorkfileRef(ref))
      } catch {
        // 非法 ref 不补路径，提示词照常出。
      }
    }
    const workfileIds = [...new Set([...workfileLocations.values()].map((item) => item.id))]
    const workfileRows =
      workfileIds.length === 0
        ? []
        : await tx
            .select({
              id: workfiles.id,
              computerId: workfiles.computerId,
              sourceTaskId: workfiles.sourceTaskId,
              extension: workfiles.extension,
              canonicalPath: workfiles.canonicalPath,
            })
            .from(workfiles)
            .where(inArray(workfiles.id, workfileIds))
    const workfileById = new Map(workfileRows.map((row) => [Number(row.id), row]))
    const workfileMetadata =
      task.status === 'open'
        ? [...workfileLocations.entries()].flatMap(([, location]) => {
            const row = workfileById.get(location.id)
            if (!row) return []
            if (Number(row.computerId) !== Number(authority.computer.id)) return []
            if (Number(row.sourceTaskId) !== taskId) return []
            if (!workfileLocationMatches(row, location)) return []
            // ref 统一给标准形态：daemon 用正文里的完整链接做 key，相对部分对不上。
            return [{ ref: createWorkfileRef(location), canonicalPath: row.canonicalPath }]
          })
        : []
    return {
      items,
      // 任务当前水位：daemon 发现本机游标超前（服务端数据回退）时用它把游标下调，
      // 不这样做的话新事件会被 `id > 游标` 过滤掉，会话静默停住。
      watermark,
      agentIds: task.agentIds,
      agentIdentities: identities,
      userIdentities,
      programTokenIdentities,
      taskIdentities,
      workfiles: workfileMetadata,
      ownerUserId: task.ownerUserId == null ? null : Number(task.ownerUserId),
      createdByUserId: task.createdByUserId == null ? null : Number(task.createdByUserId),
      // readThroughEventId = 本批实际末条：Daemon 翻页从这里继续。
      // 旧实现返回任务最终 watermark，hasMore 页会静默跳过中间页。
      readThroughEventId: items.at(-1)?.id ?? p.afterEventId,
      hasMore: rows.length > p.limit,
    }
  })
}

const context: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      sessionId: IdSchema,
      taskId: z.number().int().positive().optional(),
      agentId: IdSchema.optional(),
    }),
    raw,
  )
  const db = sql(ctx)
  await assertSessionComputer(ctx, p.sessionId)
  const authority = await sessionAuthority(db, p.sessionId)
  // 设备 owner 的全局 git 提交身份：Daemon 在会话启动时只补缺失地写入，
  // 与 Gitea 配置流程同一数据源。owner 行不存在时不下发。
  const [gitOwner] = await db
    .select({ displayName: users.displayName, account: users.account })
    .from(users)
    .where(eq(users.id, Number(authority.computer.ownerUserId)))
    .limit(1)
  const ownerUserId =
    authority.task.ownerUserId === null || authority.task.ownerUserId === undefined
      ? null
      : Number(authority.task.ownerUserId)
  const storedReferencedIds = numberArray(authority.task.referencedRepoIds)
  const referencedRows = storedReferencedIds.length
    ? await db
        .select()
        .from(repos)
        .where(and(inArray(repos.id, storedReferencedIds), isNull(repos.deletedAt)))
    : []
  const referencedById = new Map(referencedRows.map((repo) => [Number(repo.id), repo]))
  // 引用库投影原样下发（只丢弃不存在的库、软删还在查询层过滤），按 tasks.referencedRepoIds
  // 原顺序；投递链路不做权限过滤，权限由 Agent 取用时的 repo/get 判定（负责人 236858）。
  // 同步写回返回的 task，维持 daemon 的等长逐位契约。
  const referencedRepos = storedReferencedIds.flatMap((repoId) => {
    const repo = referencedById.get(Number(repoId))
    return repo ? [repoRow(repo)] : []
  })
  const referencedRepoIds = referencedRepos.map((repo) => Number(repo.id))
  const agentMemory = await renderSessionMemory(db, {
    userId: ownerUserId,
    teamId: Number(authority.task.teamId),
  })
  const credentialCatalog = await buildCredentialCatalog(db, ctx.deps.secretBox, {
    taskId: Number(authority.task.id),
    taskOpen: authority.task.status === 'open',
    declaredIds: numberArray(authority.task.credentialIds),
  })
  // 父子关系进首提示：父任务标题用于子任务判断描述是委派还是自己的任务；
  // 子任务只给直属、open、代码库未删的，关闭后不再是可代管对象。
  const taskId = Number(authority.task.id)
  const parentTaskId = authority.task.parentTaskId
  const [parentTask] =
    parentTaskId == null
      ? []
      : await db
          .select({ title: tasks.title })
          .from(tasks)
          .where(and(eq(tasks.id, Number(parentTaskId)), taskRepoNotDeleted(db)))
          .limit(1)
  const childTasks = await openChildTasks(db, taskId)
  return {
    session: {
      id: Number(authority.session.id),
      taskId: Number(authority.session.taskId),
      agentId: Number(authority.session.agentId),
      computerId: Number(authority.session.computerId),
    },
    agent: {
      id: Number(authority.agent.id),
      computerId: Number(authority.agent.computerId),
      name: String(authority.agent.name),
      description: String(authority.agent.description),
      providerId: authority.agent.providerId === null ? null : Number(authority.agent.providerId),
      runtimeType: String(authority.agent.runtimeType),
      builtinModel: String(authority.agent.builtinModel),
      modelId: authority.agent.modelId === null ? null : String(authority.agent.modelId),
      modelApi: authority.agent.modelApi === null ? null : String(authority.agent.modelApi),
      reasoningEffort:
        authority.agent.reasoningEffort === null ? null : String(authority.agent.reasoningEffort),
      toolsMode: authority.agent.toolsMode === null ? null : String(authority.agent.toolsMode),
      contextCompactionPercent:
        authority.agent.contextCompactionPercent === null
          ? null
          : Number(authority.agent.contextCompactionPercent),
      order: authority.agent.order === null ? null : Number(authority.agent.order),
      createdAt: Number(authority.agent.createdAt),
      updatedAt: Number(authority.agent.updatedAt),
    },
    // teamName/teamDescription 供 daemon 首提示的「团队」行与描述块；taskRow 已有可选 teamName 通道。
    // credentialIds 只下发 catalog 中存活可用的 id：daemon 按它裁剪上次物化的秘密文件，
    // 不能用 tasks 原始数组，否则已删凭证的旧文件在 resume 时不会被清掉。
    task: {
      ...taskRow({ ...authority.task, teamName: authority.team.name }),
      teamDescription:
        authority.team.description == null ? null : String(authority.team.description),
      parentTitle: parentTask?.title ?? null,
      childTasks,
      credentialIds: credentialCatalog.map((entry) => entry.credentialId),
      referencedRepoIds,
    },
    repo: (() => {
      if (!authority.repo || authority.repo.deletedAt !== null)
        throw new RpcError('RepoDeleted', '代码库已删除')
      return repoRow(authority.repo)
    })(),
    referencedRepos,
    agentMemory,
    credentialCatalog,
    ...gitIdentityForComputerOwner(gitOwner),
  }
}

const sessionBinding: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ sessionId: IdSchema }), raw)
  const db = sql(ctx)
  await assertSessionComputer(ctx, p.sessionId)
  const [row] = await db
    .select({
      sessionId: sessions.id,
      taskId: sessions.taskId,
      agentId: sessions.agentId,
      computerId: sessions.computerId,
      canonicalTaskId: tasks.id,
      canonicalComputerId: computers.id,
      computerDeletedAt: computers.deletedAt,
      createdAt: sessions.createdAt,
      taskLastEventId: tasks.lastEventId,
    })
    .from(sessions)
    .leftJoin(tasks, eq(tasks.id, sessions.taskId))
    .leftJoin(computers, eq(computers.id, sessions.computerId))
    .where(eq(sessions.id, p.sessionId))
  if (!row) throw new RpcError('SessionNotFound', 'Session not found', { sessionId: p.sessionId })
  if (row.canonicalTaskId === null || row.canonicalComputerId === null)
    throw new RpcError('InternalError', 'Canonical session relationship is broken')
  if (row.computerDeletedAt !== null)
    throw new RpcError('ComputerDeleted', 'Computer is deleted', { computerId: row.computerId })
  return {
    sessionId: row.sessionId,
    taskId: row.taskId,
    agentId: row.agentId,
    computerId: row.computerId,
    // 身份与水位：daemon 用它们判断本机断点是否属于这个会话、游标是否超前。
    createdAt: row.createdAt,
    taskLastEventId: row.taskLastEventId ?? 0,
  }
}

function credentialAccessMessage(reason: CredentialAccessReason | null): string {
  switch (reason) {
    case 'not_declared':
      return CREDENTIAL_NOT_DECLARED_MESSAGE
    case 'credential_deleted':
      return '该凭证已被删除'
    case 'task_closed':
      return '任务已关闭，凭证授权已失效'
    case 'task_mismatch':
      return '该凭证属于其他任务，不能在本任务使用'
    case 'team_deleted':
      return '该凭证所属团队已删除'
    case 'owner_disabled':
      return '该凭证的 owner 已停用'
    default:
      return '该凭证不可用于本任务'
  }
}

const credential: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ sessionId: IdSchema, credentialId: IdSchema }), raw)
  const db = sql(ctx)
  await assertSessionComputer(ctx, p.sessionId)
  const authority = await sessionAuthority(db, p.sessionId)
  const taskId = Number(authority.task.id)
  const declaredIds = numberArray(authority.task.credentialIds)
  const [credential] = await db
    .select()
    .from(credentials)
    .where(and(eq(credentials.id, p.credentialId), isNull(credentials.deletedAt)))
  if (!credential) throw new RpcError('ObjectNotFound', '该凭证已被删除')
  const ownerTaskId =
    credential.taskId === null || credential.taskId === undefined ? null : Number(credential.taskId)
  const teamId =
    credential.teamId === null || credential.teamId === undefined ? null : Number(credential.teamId)
  const ownerUserId = credential.ownerUserId === null ? null : Number(credential.ownerUserId)
  const [ownerUser] =
    ownerTaskId === null && teamId === null && ownerUserId !== null
      ? await db
          .select({ status: users.status })
          .from(users)
          .where(eq(users.id, ownerUserId))
          .limit(1)
      : []
  const [team] =
    teamId === null
      ? []
      : await db
          .select({ deletedAt: teams.deletedAt })
          .from(teams)
          .where(eq(teams.id, teamId))
          .limit(1)
  // 特权执行者按任务负责人的可读性判定；task 凭证创建即声明，helper 返回 false，仍只靠声明。
  const privileged = await isPrivilegedExecutorByTask(db, Number(authority.agent.id), taskId)
  const readableByActor =
    privileged &&
    (await canActorReadCredential(
      db,
      await resolveRepoReadActorForUser(db, Number(authority.task.ownerUserId)),
      credential,
    ))
  const verdict = judgeCredentialAccess(credential, {
    declared: declaredIds.includes(p.credentialId) || readableByActor,
    taskId,
    taskOpen: authority.task.status === 'open',
    teamDeleted: teamId !== null && (team === undefined || team.deletedAt !== null),
    ownerUserActive: ownerUser?.status === 'active',
    deleted: false,
  })
  if (!verdict.usable)
    throw new RpcError('PermissionDenied', credentialAccessMessage(verdict.reason))
  const box = ctx.deps.secretBox
  const envText = box.open(SECRET_AAD.credentialsEnvText, credential.envText)
  const files = (
    await db
      .select({
        name: credentialFiles.name,
        content: credentialFiles.content,
        contentEncoding: credentialFiles.contentEncoding,
        sizeBytes: credentialFiles.sizeBytes,
      })
      .from(credentialFiles)
      .where(eq(credentialFiles.credentialId, p.credentialId))
      .orderBy(asc(credentialFiles.name))
  ).map((file) => ({
    ...file,
    content: box.open(SECRET_AAD.credentialFilesContent, file.content),
  }))
  // 防御：正常关闭后是软删（上面查不到）；此处兜底「行未删但内容已清」的异常数据。
  if (
    ownerTaskId !== null &&
    envText.length === 0 &&
    files.every((file) => file.content.length === 0)
  )
    throw new RpcError('InvalidParams', '该凭证内容已清除，无法使用')
  const payload = {
    credentialId: credential.id,
    name: credential.name,
    instructions: credential.instructions,
    envKeys: parseEnvKeys(envText),
    envText,
    files,
  }
  await recordAuditStandalone(db, {
    action: 'daemon/credential/materialize',
    targetType: 'credential',
    targetId: p.credentialId,
    targetName: String(credential.name),
    actor: agentAuditActor(authority),
    after: {
      sessionId: Number(authority.session.id),
      taskId: Number(authority.task.id),
      agentId: Number(authority.agent.id),
      computerId: Number(authority.computer.id),
    },
    sourceIp: ctx.sourceIp ?? null,
    requestId: ctx.requestId,
  })
  return payload
}

const provider: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ sessionId: IdSchema, providerId: IdSchema }), raw)
  const db = sql(ctx)
  await assertSessionComputer(ctx, p.sessionId)
  const authority = await sessionAuthority(db, p.sessionId)
  if (Number(authority.agent.providerId) !== p.providerId)
    throw new RpcError('PermissionDenied', 'Provider does not belong to the Session Agent')
  const [provider] = await db
    .select()
    .from(modelProviders)
    .where(and(eq(modelProviders.id, p.providerId), isNull(modelProviders.deletedAt)))
  if (!provider) throw new RpcError('ObjectNotFound', 'Provider not found')
  if (Number(provider.ownerUserId) !== Number(authority.computer.ownerUserId))
    throw new RpcError('PermissionDenied', 'Provider does not belong to the Computer owner')
  const modelApi = authority.agent.modelApi
  if (
    modelApi !== 'anthropic.messages' &&
    modelApi !== 'openai.chat' &&
    modelApi !== 'google.generative-ai' &&
    modelApi !== 'openai.responses'
  )
    throw new RpcError('InternalError', 'Agent model API is invalid')
  const baseUrl =
    modelApi === 'anthropic.messages'
      ? provider.anthropicUrl
      : modelApi === 'google.generative-ai'
        ? provider.geminiUrl
        : provider.openaiUrl
  if (!baseUrl) throw new RpcError('InternalError', 'Selected Provider URL is missing')
  const payload = {
    providerId: provider.id,
    apiKey: ctx.deps.secretBox.open(SECRET_AAD.modelProvidersApiKey, provider.apiKey),
    baseUrl,
    modelId: authority.agent.modelId,
    modelApi,
    reasoningEffort: authority.agent.reasoningEffort,
  }
  await recordAuditStandalone(
    db,
    {
      action: 'daemon/provider/materialize',
      targetType: 'modelProvider',
      targetId: p.providerId,
      targetName: String(provider.name),
      actor: agentAuditActor(authority),
      after: {
        sessionId: Number(authority.session.id),
        taskId: Number(authority.task.id),
        agentId: Number(authority.agent.id),
        computerId: Number(authority.computer.id),
        modelId: authority.agent.modelId === null ? null : String(authority.agent.modelId),
        modelApi,
      },
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
    },
    { dedupe: true },
  )
  return payload
}

const contextReset: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      sessionId: IdSchema,
      // 只用于重置记录，不参与决策；缺省记 null。
      compactionCount: z.number().int().nonnegative().optional(),
    }),
    raw,
  )
  await assertSessionComputer(ctx, p.sessionId)
  const at = Date.now()
  // 事务外也要用它做观测记录与 enqueueTask，因此在这里承接从会话行推导出的值。
  let resolvedTaskId: number | null = null
  const outcome = await ctx.deps.committedChanges.transaction(sql(ctx), async (tx, changes) => {
    // 锁序：先任务、后会话（ADR 全局顺序）。sessions.taskId 不可变，所以先用普通读拿 taskId/agentId，
    // 锁完任务再锁会话行；反过来（先会话后任务）会与事件写入「任务 → 会话」成环，并发时 40P01。
    const [initial] = await tx.select().from(sessions).where(eq(sessions.id, p.sessionId)).limit(1)
    if (!initial) throw new RpcError('SessionNotFound', `会话 ${p.sessionId} 不存在`)
    // task/agent 一律从会话行推导：调用方不再传，也不再拿同一份数据自己跟自己比。
    const taskId = Number(initial.taskId)
    const agentId = Number(initial.agentId)
    resolvedTaskId = taskId

    const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for('update')
    // 判定顺序（task/agent 必须先于 reset）：已关闭任务 / 已停用（不在 agentIds）Agent 不复用、不新建。
    if (!task) return { status: 'not_applicable' as const }
    if (task.status !== 'open' || !task.agentIds.includes(agentId)) {
      return { status: 'not_applicable' as const }
    }

    // 任务锁之后才锁会话行：锁定后再读一次，后续分支用的都是这把锁看到的状态。
    const [session] = await tx
      .select()
      .from(sessions)
      .where(eq(sessions.id, p.sessionId))
      .for('update')
    if (!session) throw new RpcError('SessionNotFound', `会话 ${p.sessionId} 不存在`)

    if (session.desiredState === 'active') {
      const [ended] = await tx
        .update(sessions)
        .set({
          desiredState: 'ended',
          desiredReason: 'abandon',
          desiredEndedAt: at,
          updatedAt: at,
        })
        .where(and(eq(sessions.id, session.id), eq(sessions.desiredState, 'active')))
        .returning()
      if (!ended) throw new RpcError('ObjectModified', '会话状态已变化')
      recordSessionChange(changes, 'updated', ended)
      // 同一事务内先把 S 置 ended，再调 planner；forceNewSessionAgents 确保不复用旧会话。
      const plan = await planSessionTargetInTransaction(
        tx,
        taskId,
        at,
        { forceNewSessionAgents: [agentId] },
        changes,
      )
      const newSessionId = plan.ensure.find((item) => item.agentId === agentId)?.sessionId
      if (newSessionId === undefined) throw new RpcError('InternalError', '重置未创建新会话')
      return { status: 'reset' as const, oldSessionId: session.id, newSessionId }
    }

    const [activeN] = await tx
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.taskId, taskId),
          eq(sessions.agentId, agentId),
          eq(sessions.desiredState, 'active'),
        ),
      )
      .orderBy(desc(sessions.createdAt), desc(sessions.id))
      .limit(1)
    if (activeN) return { status: 'already_ended' as const, newSessionId: activeN.id }
    return { status: 'not_applicable' as const }
  })
  // 结构化观测记录（校准 N、排查）；S 是本 handler 自己置 ended 的，planner 的 active 看不到它，
  // 因此必须显式 enqueue，才会 stop 旧 runtime、ensure 新会话。
  console.log(
    `[context-reset] session=${p.sessionId} task=${resolvedTaskId} status=${outcome.status} count=${p.compactionCount ?? null}`,
  )
  // reset 与 already_ended 都显式 enqueue（幂等）：S 是本 handler 自己置 ended 的，
  // planner 的 active 看不到它，不 enqueue 旧 runtime 不会被 stop；not_applicable 交给生命周期。
  if (outcome.status === 'reset' || outcome.status === 'already_ended') {
    if (resolvedTaskId === null) throw new RpcError('InternalError', '重置缺少 task 上下文')
    await ctx.deps.coordinator.enqueueTask(resolvedTaskId)
  }
  return outcome
}

export function registerDaemonContextRoutes(register: Register) {
  register('daemon/session/taskEventsCatchUp', catchUp)
  register('daemon/session/binding/get', sessionBinding)
  register('daemon/session/contextReset', contextReset)
  register('daemon/executionContext/get', context)
  register('daemon/credential/materialize', credential)
  register('daemon/provider/materialize', provider)
}
