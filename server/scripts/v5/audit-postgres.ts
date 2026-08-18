import { type SQL, sql } from 'drizzle-orm'

interface SqlExecutor {
  execute(query: SQL): PromiseLike<{ rows: unknown[] }>
}

async function violationCount(db: SqlExecutor, query: SQL): Promise<number> {
  const result = await db.execute(query)
  const row = result.rows[0] as { count?: number } | undefined
  return Number(row?.count ?? 0)
}

export async function auditImportedReferences(
  db: SqlExecutor,
  tombstoneIds: number[],
): Promise<void> {
  const checks: Array<[string, SQL]> = [
    [
      'credentialFiles.credentialId',
      sql`SELECT count(*)::int AS count FROM "credentialFiles" child LEFT JOIN "credentials" parent ON parent.id=child."credentialId" WHERE parent.id IS NULL`,
    ],
    [
      'agents.computerId',
      sql`SELECT count(*)::int AS count FROM "agents" child LEFT JOIN "computers" parent ON parent.id=child."computerId" WHERE parent.id IS NULL`,
    ],
    [
      'agents.providerId',
      sql`SELECT count(*)::int AS count FROM "agents" child LEFT JOIN "modelProviders" parent ON parent.id=child."providerId" WHERE child."providerId" IS NOT NULL AND parent.id IS NULL`,
    ],
    [
      'repos.computerId',
      sql`SELECT count(*)::int AS count FROM "repos" child LEFT JOIN "computers" parent ON parent.id=child."computerId" WHERE child."computerId" IS NOT NULL AND parent.id IS NULL`,
    ],
    [
      'repos.credentialIds',
      sql`SELECT count(*)::int AS count FROM "repos" row CROSS JOIN LATERAL jsonb_array_elements_text(row."credentialIds") item LEFT JOIN "credentials" parent ON parent.id=item.value::int WHERE parent.id IS NULL`,
    ],
    [
      'memories.owner',
      sql`SELECT count(*)::int AS count FROM "memories" row LEFT JOIN "agents" agent ON agent.id=row."agentId" LEFT JOIN "repos" repo ON repo.id=row."repoId" WHERE (row.scope='agent' AND agent.id IS NULL) OR (row.scope='repo' AND repo.id IS NULL)`,
    ],
    [
      'memories.taskIds',
      sql`SELECT count(*)::int AS count FROM "memories" row WHERE (row."createdTaskId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "tasks" t WHERE t.id=row."createdTaskId")) OR (row."lastUsedTaskId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "tasks" t WHERE t.id=row."lastUsedTaskId"))`,
    ],
    [
      'tasks.repoId',
      sql`SELECT count(*)::int AS count FROM "tasks" child LEFT JOIN "repos" parent ON parent.id=child."repoId" WHERE parent.id IS NULL`,
    ],
    [
      'tasks.agentIds',
      sql`SELECT count(*)::int AS count FROM "tasks" row CROSS JOIN LATERAL jsonb_array_elements_text(row."agentIds" || row."pausedAgentIds" || row."recurringAgentIds") item LEFT JOIN "agents" parent ON parent.id=item.value::int WHERE parent.id IS NULL`,
    ],
    [
      'tasks.agentRoles',
      sql`SELECT count(*)::int AS count FROM "tasks" row WHERE (row."executorAgentId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "agents" a WHERE a.id=row."executorAgentId")) OR (row."reviewerAgentId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "agents" a WHERE a.id=row."reviewerAgentId"))`,
    ],
    [
      'tasks.relatedIds',
      sql`SELECT count(*)::int AS count FROM "tasks" row CROSS JOIN LATERAL jsonb_array_elements_text(row."relatedIds") item LEFT JOIN "tasks" parent ON parent.id=item.value::int WHERE parent.id IS NULL`,
    ],
    [
      'tasks.referencedRepoIds',
      sql`SELECT count(*)::int AS count FROM "tasks" row CROSS JOIN LATERAL jsonb_array_elements_text(row."referencedRepoIds") item LEFT JOIN "repos" parent ON parent.id=item.value::int WHERE parent.id IS NULL`,
    ],
    [
      'tasks.credentialIds',
      sql`SELECT count(*)::int AS count FROM "tasks" row CROSS JOIN LATERAL jsonb_array_elements_text(row."credentialIds") item LEFT JOIN "credentials" parent ON parent.id=item.value::int WHERE parent.id IS NULL`,
    ],
    [
      'tasks.lastEventId',
      sql`SELECT count(*)::int AS count FROM "tasks" row LEFT JOIN "taskEvents" event ON event.id=row."lastEventId" AND event."taskId"=row.id WHERE row."lastEventId" IS NOT NULL AND event.id IS NULL`,
    ],
    [
      'taskEvents.taskId',
      sql`SELECT count(*)::int AS count FROM "taskEvents" child LEFT JOIN "tasks" parent ON parent.id=child."taskId" WHERE parent.id IS NULL`,
    ],
    [
      'taskEvents.relatedTaskId',
      sql`SELECT count(*)::int AS count FROM "taskEvents" child LEFT JOIN "tasks" parent ON parent.id=child."relatedTaskId" WHERE child."relatedTaskId" IS NOT NULL AND parent.id IS NULL`,
    ],
    [
      'taskEvents.authorTaskId',
      sql`SELECT count(*)::int AS count FROM "taskEvents" child LEFT JOIN "tasks" parent ON parent.id=child."authorTaskId" WHERE child."authorTaskId" IS NOT NULL AND parent.id IS NULL`,
    ],
    [
      'taskEvents.authorContract',
      sql`SELECT count(*)::int AS count FROM "taskEvents" row WHERE (row."authorType" IN ('human','system') AND (row."authorId" IS NOT NULL OR row."authorTaskId" IS NOT NULL)) OR (row."authorType"='agent' AND (row."authorId" IS NULL OR row."authorTaskId" IS NULL)) OR row."authorType" NOT IN ('human','system','agent')`,
    ],
    [
      'sessions.references',
      sql`SELECT count(*)::int AS count FROM "sessions" row LEFT JOIN "tasks" task ON task.id=row."taskId" LEFT JOIN "agents" agent ON agent.id=row."agentId" LEFT JOIN "computers" computer ON computer.id=row."computerId" WHERE task.id IS NULL OR agent.id IS NULL OR computer.id IS NULL`,
    ],
    [
      'attachments.taskId',
      sql`SELECT count(*)::int AS count FROM "attachments" child LEFT JOIN "tasks" parent ON parent.id=child."taskId" WHERE child."taskId" IS NOT NULL AND parent.id IS NULL`,
    ],
    [
      'collections.repoIds',
      sql`SELECT count(*)::int AS count FROM "collections" row CROSS JOIN LATERAL jsonb_array_elements_text(row."repoIds") item LEFT JOIN "repos" parent ON parent.id=item.value::int WHERE parent.id IS NULL`,
    ],
  ]
  if (tombstoneIds.length === 0)
    checks.push([
      'taskEvents.authorId',
      sql`SELECT count(*)::int AS count FROM "taskEvents" row LEFT JOIN "agents" agent ON agent.id=row."authorId" WHERE row."authorType"='agent' AND agent.id IS NULL`,
    ])
  else {
    const values = sql.join(
      tombstoneIds.map((id) => sql`${id}`),
      sql`, `,
    )
    checks.push([
      'taskEvents.authorId',
      sql`SELECT count(*)::int AS count FROM "taskEvents" row LEFT JOIN "agents" agent ON agent.id=row."authorId" WHERE row."authorType"='agent' AND agent.id IS NULL AND row."authorId" NOT IN (${values})`,
    ])
  }
  const violations: string[] = []
  for (const [label, query] of checks) {
    const count = await violationCount(db, query)
    if (count > 0) violations.push(`${label}=${count}`)
  }
  if (violations.length > 0)
    throw new Error(`PostgreSQL reference audit failed: ${violations.join(', ')}`)
}
