import {
  buildAgentChanges,
  isDroppedEventType,
  isImportableEventType,
  mapEndedReason,
  mapWorkflowEventStage,
  normalizeEventAuthor,
  resolveWorkflowStage,
} from './import-mapping.js'
import {
  rewriteAgentChanges,
  rewriteIdArray,
  rewriteMentions,
  rewriteV5AttachmentRefs,
} from './import-text.js'
import {
  type ImportContext,
  type ImportRows,
  nullableNumber,
  nullableString,
  numberValue,
  parseJson,
  type SourceRow,
  stringValue,
} from './import-types.js'

function count(ctx: ImportContext, table: string): number {
  return (ctx.source.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
}

function rewriteText(ctx: ImportContext, value: string | null): string | null {
  if (value === null) return null
  const result = rewriteMentions(value, {
    agents: ctx.maps.agents,
    tasks: ctx.maps.tasks,
    repos: ctx.maps.repos,
    credentials: ctx.maps.credentials,
  })
  ctx.report.mentions.rewritten += result.rewritten
  ctx.report.mentions.keptUnmapped += result.matched - result.rewritten
  return rewriteV5AttachmentRefs(result.text)
}

export function buildWorkRows(ctx: ImportContext, rows: ImportRows): void {
  buildTasks(ctx, rows)
  buildEvents(ctx, rows)
  buildSessions(ctx, rows)
}

function buildTasks(ctx: ImportContext, rows: ImportRows): void {
  const sourceCount = count(ctx, 'tasks')
  const mapAgent = (value: string | null, label: string): number | null => {
    if (value === null) return null
    const mapped = ctx.maps.agents.get(value)
    if (mapped === undefined) throw new Error(`${label} references unmapped agent ${value}`)
    return mapped
  }
  for (const row of ctx.source
    .prepare('SELECT * FROM tasks ORDER BY created_at,id')
    .iterate() as Iterable<SourceRow>) {
    const id = stringValue(row.id)
    const newId = ctx.maps.tasks.get(id)
    if (newId === undefined) throw new Error(`Unmapped task ${id}`)
    const rewrite = (
      value: unknown,
      map: Map<string, number>,
      label: string,
      onUnmapped: 'throw' | 'drop' = 'throw',
    ) => rewriteIdArray(stringValue(value ?? '[]'), map, { label, onUnmapped })
    const agentIds = rewrite(row.agent_ids, ctx.maps.agents, `tasks.${id}.agentIds`)
    const pausedAgentIds = rewrite(
      row.paused_agent_ids,
      ctx.maps.agents,
      `tasks.${id}.pausedAgentIds`,
    )
    const recurringAgentIds = rewrite(
      row.recurring_agent_ids,
      ctx.maps.agents,
      `tasks.${id}.recurringAgentIds`,
    )
    const relatedIds = rewrite(row.related_ids, ctx.maps.tasks, `tasks.${id}.relatedIds`)
    const referencedRepoIds = rewrite(
      row.referenced_repo_ids,
      ctx.maps.repos,
      `tasks.${id}.referencedRepoIds`,
    )
    const credentialIds = rewrite(
      row.credential_ids,
      ctx.maps.credentials,
      `tasks.${id}.credentialIds`,
      'drop',
    )
    for (const credential of credentialIds.dropped)
      ctx.report.droppedCredentialRefs.push({ task: id, credential })
    rows.tasks.push({
      id: newId,
      repoId: ctx.maps.repos.get(stringValue(row.repo_id)) as number,
      title: stringValue(row.title),
      description: rewriteText(ctx, stringValue(row.description ?? '')) ?? '',
      status: stringValue(row.status),
      agentIds: parseJson<number[]>(agentIds.json),
      pausedAgentIds: parseJson<number[]>(pausedAgentIds.json),
      executorAgentId: mapAgent(
        nullableString(row.executor_agent_id),
        `tasks.${id}.executorAgentId`,
      ),
      reviewerAgentId: mapAgent(
        nullableString(row.reviewer_agent_id),
        `tasks.${id}.reviewerAgentId`,
      ),
      lastEventId: nullableNumber(row.last_event_id),
      relatedIds: parseJson<number[]>(relatedIds.json),
      createdAt: numberValue(row.created_at),
      updatedAt: numberValue(row.updated_at),
      closedAt: nullableNumber(row.closed_at),
      isRecurring: numberValue(row.is_recurring ?? 0) !== 0,
      recurrenceRule: nullableString(row.recurrence_rule),
      dtstart: nullableNumber(row.dtstart),
      lastTriggeredAt: nullableNumber(row.last_triggered_at),
      recurringAgentIds: parseJson<number[]>(recurringAgentIds.json),
      nextRunAt: nullableNumber(row.next_run_at),
      workflowStage: resolveWorkflowStage(
        nullableString(row.workflow_stage),
        nullableString(row.stage),
        stringValue(row.status),
      ),
      privilegedMode: numberValue(row.privileged_mode ?? 0) !== 0,
      credentialIds: parseJson<number[]>(credentialIds.json),
      referencedRepoIds: parseJson<number[]>(referencedRepoIds.json),
      autoFollowUpEnabled: numberValue(row.auto_follow_up_enabled ?? 0) !== 0,
      autoFollowUpLastActivityAt: nullableNumber(row.auto_follow_up_last_activity_at),
    })
  }
  ctx.report.tables.push({ table: 'tasks', source: sourceCount, imported: sourceCount, dropped: 0 })
}

function buildEvents(ctx: ImportContext, rows: ImportRows): void {
  const sourceCount = count(ctx, 'task_events')
  const deadAuthorEvents = new Map<string, number>()
  for (const row of ctx.source
    .prepare('SELECT * FROM task_events ORDER BY id')
    .iterate() as Iterable<SourceRow>) {
    const type = stringValue(row.type)
    if (isDroppedEventType(type)) continue
    if (!isImportableEventType(type))
      throw new Error(`Unknown v5 event type '${type}' at task_events.${row.id}`)
    const oldTaskId = stringValue(row.task_id)
    const taskId = ctx.maps.tasks.get(oldTaskId)
    if (taskId === undefined)
      throw new Error(`task_events.${row.id} references unmapped task ${oldTaskId}`)
    const author = normalizeEventAuthor(
      stringValue(row.author_type),
      nullableString(row.author_id),
      nullableString(row.author_task_id),
      oldTaskId,
    )
    let authorId: number | null = null
    let authorTaskId: number | null = null
    if (author.authorId !== null) {
      authorId =
        ctx.maps.agents.get(author.authorId) ?? ctx.maps.deadAuthors.get(author.authorId) ?? null
      if (authorId === null)
        throw new Error(`task_events.${row.id} references unmapped author ${author.authorId}`)
      if (!ctx.maps.agents.has(author.authorId))
        deadAuthorEvents.set(author.authorId, (deadAuthorEvents.get(author.authorId) ?? 0) + 1)
      authorTaskId =
        (author.authorTaskId ? ctx.maps.tasks.get(author.authorTaskId) : undefined) ?? taskId
    }
    let agentChanges: unknown = null
    if (type === 'agents_updated') {
      const changes = parseJson<Array<Record<string, unknown>>>(
        buildAgentChanges(
          nullableString(row.changes_json),
          nullableString(row.agents_added),
          nullableString(row.agents_removed),
          nullableString(row.agents_paused),
        ),
      )
      const rewritten = rewriteAgentChanges(changes, ctx.maps.agents)
      ctx.report.droppedAgentChanges += rewritten.dropped
      agentChanges = rewritten.changes
    }
    let relatedTaskId: number | null = null
    if (
      type === 'tasks_linked' &&
      row.related_task_id !== null &&
      row.related_task_id !== undefined
    ) {
      relatedTaskId = ctx.maps.tasks.get(stringValue(row.related_task_id)) ?? null
      if (relatedTaskId === null)
        throw new Error(
          `task_events.${row.id} references unmapped related task ${row.related_task_id}`,
        )
    }
    const workflowAction = type === 'workflow_action' ? nullableString(row.workflow_action) : null
    const importedType =
      type === 'workflow_action' && workflowAction === 'propose' ? 'comment' : type
    rows.taskEvents.push({
      id: numberValue(row.id),
      taskId,
      type: importedType,
      authorId,
      authorType: stringValue(row.author_type),
      authorTaskId,
      createdAt: numberValue(row.created_at),
      content: rewriteText(ctx, nullableString(row.content)),
      agentChanges,
      relatedTaskId,
      workflowAction: importedType === 'workflow_action' ? workflowAction : null,
      oldStage:
        importedType === 'workflow_action'
          ? mapWorkflowEventStage(nullableString(row.old_stage))
          : null,
      newStage:
        importedType === 'workflow_action'
          ? mapWorkflowEventStage(nullableString(row.new_stage))
          : null,
    })
  }
  for (const [slug, events] of deadAuthorEvents)
    ctx.report.deadAuthors.push({
      slug,
      tombstoneId: ctx.maps.deadAuthors.get(slug) as number,
      events,
    })
  ctx.report.taskEvents = {
    source: sourceCount,
    imported: rows.taskEvents.length,
    dropped: sourceCount - rows.taskEvents.length,
  }
}

function buildSessions(ctx: ImportContext, rows: ImportRows): void {
  const sourceCount = count(ctx, 'sessions')
  for (const row of ctx.source
    .prepare('SELECT * FROM sessions ORDER BY created_at,id')
    .iterate() as Iterable<SourceRow>) {
    const id = ctx.maps.sessions.get(stringValue(row.id))
    if (id === undefined) continue
    const endedAt = nullableNumber(row.ended_at) ?? ctx.now
    const reason = mapEndedReason(nullableString(row.ended_reason)) ?? 'abandon'
    rows.sessions.push({
      id,
      taskId: ctx.maps.tasks.get(stringValue(row.task_id)) as number,
      agentId: ctx.maps.agents.get(stringValue(row.agent_id)) as number,
      computerId: ctx.computerId,
      desiredState: 'ended',
      desiredReason: reason,
      lastStatus: nullableString(row.ended_reason) === 'failed' ? 'failed' : 'ended',
      lastStatusAt: endedAt,
      createdAt: numberValue(row.created_at),
      updatedAt: endedAt,
      desiredEndedAt: endedAt,
    })
  }
  ctx.report.sessions = {
    source: sourceCount,
    imported: rows.sessions.length,
    dropped: sourceCount - rows.sessions.length,
  }
}
