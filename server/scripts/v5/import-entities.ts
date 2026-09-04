import { mapRepoType } from './import-mapping.js'
import { rewriteIdArray } from './import-text.js'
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

function validatedJsonText(value: unknown): string {
  const text = stringValue(value)
  parseJson<unknown>(text)
  return text
}

export function buildEntityRows(
  ctx: ImportContext,
  rows: ImportRows,
  options: { computerName: string; stubRepos: string[] },
): void {
  rows.computers.push({
    id: ctx.computerId,
    name: options.computerName,
    daemonEndpoint: null,
    deletedAt: null,
    createdAt: ctx.now,
    updatedAt: ctx.now,
  })
  buildProviders(ctx, rows)
  buildCredentials(ctx, rows)
  buildRepos(ctx, rows, options.stubRepos)
  buildAgents(ctx, rows)
  buildMemories(ctx, rows)
  buildCollections(ctx, rows)
  buildPullRequests(ctx, rows)
}
function buildProviders(ctx: ImportContext, rows: ImportRows): void {
  const sourceCount = count(ctx, 'model_providers')
  for (const row of ctx.source
    .prepare('SELECT * FROM model_providers ORDER BY created_at,id')
    .iterate() as Iterable<SourceRow>) {
    const id = stringValue(row.id)
    const env = parseJson<Record<string, string>>(stringValue(row.env ?? '{}'))
    const models = [env.ANTHROPIC_MODEL, env.OPENAI_MODEL]
      .map((model) => model?.trim())
      .filter((model): model is string => Boolean(model))
      .filter((model, index, all) => all.indexOf(model) === index)
      .map((modelId) => ({ id: modelId }))
    rows.modelProviders.push({
      id: ctx.maps.providers.get(id),
      name: ctx.names.providers.get(id) as string,
      apiKey:
        env.ANTHROPIC_AUTH_TOKEN?.trim() ||
        env.ANTHROPIC_API_KEY?.trim() ||
        env.OPENAI_API_KEY?.trim() ||
        '',
      anthropicUrl: env.ANTHROPIC_BASE_URL?.trim() || null,
      openaiUrl: env.OPENAI_BASE_URL?.trim() || null,
      isSupportResponsesApi: false,
      models,
      order: nullableNumber(row.order),
      createdAt: numberValue(row.created_at),
      updatedAt: numberValue(row.updated_at),
    })
  }
  ctx.report.tables.push({
    table: 'modelProviders',
    source: sourceCount,
    imported: sourceCount,
    dropped: 0,
  })
}
function buildCredentials(ctx: ImportContext, rows: ImportRows): void {
  const sourceCount = count(ctx, 'credentials')
  for (const row of ctx.source
    .prepare('SELECT * FROM credentials ORDER BY created_at,id')
    .iterate() as Iterable<SourceRow>) {
    const id = stringValue(row.id)
    rows.credentials.push({
      id: ctx.maps.credentials.get(id),
      name: ctx.names.credentials.get(id) as string,
      description: stringValue(row.description ?? ''),
      instructions: stringValue(row.instructions ?? ''),
      envText: stringValue(row.env_text ?? ''),
      createdAt: numberValue(row.created_at),
      updatedAt: numberValue(row.updated_at),
    })
  }
  ctx.report.tables.push({
    table: 'credentials',
    source: sourceCount,
    imported: sourceCount,
    dropped: 0,
  })
  const fileCount = count(ctx, 'credential_files')
  for (const row of ctx.source
    .prepare('SELECT * FROM credential_files ORDER BY id')
    .iterate() as Iterable<SourceRow>) {
    const credentialId = ctx.maps.credentials.get(stringValue(row.credential_id))
    if (credentialId === undefined)
      throw new Error(
        `credential_files.${row.id} references unmapped credential ${row.credential_id}`,
      )
    rows.credentialFiles.push({
      id: numberValue(row.id),
      credentialId,
      name: stringValue(row.name),
      content: stringValue(row.content),
      contentEncoding: stringValue(row.content_encoding),
      sizeBytes: numberValue(row.size_bytes),
      createdAt: numberValue(row.created_at),
      updatedAt: numberValue(row.updated_at),
    })
  }
  ctx.report.tables.push({
    table: 'credentialFiles',
    source: fileCount,
    imported: fileCount,
    dropped: 0,
  })
}
function buildRepos(ctx: ImportContext, rows: ImportRows, stubRepos: string[]): void {
  const sourceCount = count(ctx, 'repos')
  for (const row of ctx.source
    .prepare('SELECT * FROM repos ORDER BY created_at,id')
    .iterate() as Iterable<SourceRow>) {
    const id = stringValue(row.id)
    const mappedRepoType = mapRepoType(stringValue(row.repo_type))
    const gitUrl = nullableString(row.git_url)
    const repoType = mappedRepoType === 'git' && !gitUrl?.trim() ? 'empty' : mappedRepoType
    const credentialIds = rewriteIdArray(
      stringValue(row.credential_ids ?? '[]'),
      ctx.maps.credentials,
      { label: `repos.${id}.credentialIds`, onUnmapped: 'throw' },
    )
    rows.repos.push({
      id: ctx.maps.repos.get(id),
      name: ctx.names.repos.get(id) as string,
      repoType,
      computerId: repoType === 'local_path' ? ctx.computerId : null,
      gitUrl: repoType === 'empty' ? null : gitUrl,
      branch: nullableString(row.branch),
      localPath: repoType === 'local_path' ? nullableString(row.local_path) : null,
      description: nullableString(row.description),
      subdirectory: repoType === 'git' ? nullableString(row.subdirectory) : null,
      allowInitScript: repoType === 'git' ? numberValue(row.allow_init_script ?? 0) !== 0 : false,
      initSh: repoType === 'git' ? nullableString(row.init_sh) : null,
      workdirCacheJson:
        repoType !== 'git' ||
        row.workdir_cache_json === null ||
        row.workdir_cache_json === undefined
          ? null
          : validatedJsonText(row.workdir_cache_json),
      credentialIds: parseJson<number[]>(credentialIds.json),
      createdAt: numberValue(row.created_at),
      updatedAt: numberValue(row.updated_at),
    })
  }
  for (const repoId of stubRepos) {
    const earliest = (
      ctx.source.prepare('SELECT MIN(created_at) AS at FROM tasks WHERE repo_id=?').get(repoId) as {
        at: number
      }
    ).at
    rows.repos.push({
      id: ctx.maps.repos.get(repoId),
      name: ctx.names.repos.get(repoId) as string,
      repoType: 'empty',
      computerId: null,
      gitUrl: null,
      branch: null,
      localPath: null,
      description: null,
      subdirectory: null,
      allowInitScript: false,
      initSh: null,
      workdirCacheJson: null,
      credentialIds: [],
      createdAt: earliest,
      updatedAt: earliest,
    })
    ctx.report.stubRepos.push(repoId)
  }
  ctx.report.tables.push({ table: 'repos', source: sourceCount, imported: sourceCount, dropped: 0 })
}
function buildAgents(ctx: ImportContext, rows: ImportRows): void {
  const sourceCount = count(ctx, 'agents')
  for (const row of ctx.source
    .prepare('SELECT * FROM agents ORDER BY created_at,id')
    .iterate() as Iterable<SourceRow>) {
    if (stringValue(row.runtime_type) === 'external') continue
    const id = stringValue(row.id)
    const rawProvider = nullableString(row.provider_id)
    const providerId =
      rawProvider && rawProvider !== '' ? ctx.maps.providers.get(rawProvider) : null
    if (rawProvider && rawProvider !== '' && providerId === undefined)
      throw new Error(`agents.${id} references unmapped provider ${rawProvider}`)
    const agentId = ctx.maps.agents.get(id)
    if (agentId === undefined) throw new Error(`agents.${id} is not mapped`)
    rows.memoryPools.push({
      id: agentId,
      name: ctx.names.agents.get(id) as string,
      mergedIntoPoolId: null,
      deletedAt: null,
      createdAt: numberValue(row.created_at),
      updatedAt: numberValue(row.updated_at),
    })
    rows.agents.push({
      id: agentId,
      computerId: ctx.computerId,
      memoryPoolId: agentId,
      name: ctx.names.agents.get(id) as string,
      description: stringValue(row.description ?? ''),
      providerId: providerId ?? null,
      runtimeType: stringValue(row.runtime_type),
      builtinModel: stringValue(row.builtin_model ?? ''),
      order: nullableNumber(row.order),
      createdAt: numberValue(row.created_at),
      updatedAt: numberValue(row.updated_at),
    })
  }
  ctx.report.agents = {
    source: sourceCount,
    imported: rows.agents.length,
    dropped: sourceCount - rows.agents.length,
  }
}
function buildMemories(ctx: ImportContext, rows: ImportRows): void {
  const sourceCount = count(ctx, 'agent_memories')
  const mapTask = (value: string | null, label: string): number | null => {
    if (value === null) return null
    const mapped = ctx.maps.tasks.get(value)
    if (mapped === undefined) throw new Error(`${label} references unmapped task ${value}`)
    return mapped
  }
  for (const row of ctx.source
    .prepare('SELECT * FROM agent_memories ORDER BY id')
    .iterate() as Iterable<SourceRow>) {
    const agentId = ctx.maps.agents.get(stringValue(row.agent_id))
    if (agentId === undefined)
      throw new Error(`agent_memories.${row.id} references unmapped agent ${row.agent_id}`)
    rows.memories.push({
      id: numberValue(row.id),
      scope: 'agent',
      memoryPoolId: agentId,
      repoId: null,
      content: stringValue(row.content),
      maintainedBy: stringValue(row.maintained_by),
      createdTaskId: mapTask(
        nullableString(row.created_task_id),
        `agent_memories.${row.id}.createdTaskId`,
      ),
      createdAgentId: null,
      lastUsedTaskId: mapTask(
        nullableString(row.last_used_task_id),
        `agent_memories.${row.id}.lastUsedTaskId`,
      ),
      usedTaskCount: 0,
      lastActivatedAt: numberValue(row.last_activated_at),
      createdAt: numberValue(row.created_at),
      updatedAt: numberValue(row.updated_at),
      deletedAt: nullableNumber(row.deleted_at),
    })
  }
  ctx.report.tables.push({
    table: 'memories',
    source: sourceCount,
    imported: sourceCount,
    dropped: 0,
  })
}
function buildCollections(ctx: ImportContext, rows: ImportRows): void {
  const sourceCount = count(ctx, 'collections')
  for (const row of ctx.source
    .prepare('SELECT * FROM collections ORDER BY id')
    .iterate() as Iterable<SourceRow>) {
    const rewritten = rewriteIdArray(stringValue(row.repo_ids ?? '[]'), ctx.maps.repos, {
      label: `collections.${row.id}.repoIds`,
      onUnmapped: 'throw',
    })
    rows.collections.push({
      id: numberValue(row.id),
      name: stringValue(row.name),
      repoIds: parseJson<number[]>(rewritten.json),
      order: numberValue(row.order ?? 0),
      createdAt: numberValue(row.created_at),
      updatedAt: numberValue(row.updated_at),
    })
  }
  ctx.report.tables.push({
    table: 'collections',
    source: sourceCount,
    imported: sourceCount,
    dropped: 0,
  })
}
function buildPullRequests(ctx: ImportContext, rows: ImportRows): void {
  const sourceCount = count(ctx, 'pull_requests')
  for (const row of ctx.source
    .prepare('SELECT * FROM pull_requests ORDER BY id')
    .iterate() as Iterable<SourceRow>)
    rows.pullRequests.push({
      id: numberValue(row.id),
      canonicalUrl: stringValue(row.canonical_url),
      platform: stringValue(row.platform),
      host: stringValue(row.host),
      repositoryPath: stringValue(row.repository_path),
      number: numberValue(row.number),
      title: stringValue(row.title),
      state: stringValue(row.state),
      author: nullableString(row.author),
      isDraft: numberValue(row.is_draft ?? 0) !== 0,
      headLabel: stringValue(row.head_label),
      baseLabel: stringValue(row.base_label),
      mergeState: stringValue(row.merge_state),
      platformUpdatedAt: numberValue(row.platform_updated_at),
      createdAt: numberValue(row.created_at),
      lastRefreshedAt: numberValue(row.last_refreshed_at),
    })
  ctx.report.tables.push({
    table: 'pullRequests',
    source: sourceCount,
    imported: sourceCount,
    dropped: 0,
  })
}
