import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import { deleteTemporaryCredentialContents } from './attachment-routes.js'
import {
  assertComputer,
  sql as db,
  getRow,
  IdSchema,
  NameSchema,
  stamp as now,
  numberArray,
  objectNotFound,
  parse,
  type Register,
  repoRow,
} from './business-shared.js'
import { credentials, repos, tasks } from './db/schema.js'
import { mapPostgresError } from './postgres-errors.js'
import { closeTaskAndChainRecurring } from './recurring-task.js'
import { resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { lockTaskRows } from './task-events.js'

function validateGitUrl(url: string): string | null {
  if (url.startsWith('-')) return `gitUrl cannot start with "-": ${url}`
  if (url.startsWith('/')) return null
  const allowedSchemes = ['https://', 'http://', 'git@', 'ssh://', 'git://', 'file://']
  if (!allowedSchemes.some((scheme) => url.startsWith(scheme)))
    return `Unsupported gitUrl format. Allowed: ${allowedSchemes.join(', ')}, or an absolute path`
  return null
}

async function credentialIds(orm: ReturnType<typeof db>, input: number[]) {
  const ids = [...new Set(input)]
  if (ids.length === 0) return ids
  const existing = await orm
    .select({ id: credentials.id })
    .from(credentials)
    .where(and(inArray(credentials.id, ids), isNull(credentials.deletedAt)))
  const found = new Set(existing.map((row) => row.id))
  for (const id of ids) if (!found.has(id)) objectNotFound('credential', id)
  return ids
}

const repoCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      name: NameSchema,
      repoType: z.enum(['git', 'local_path', 'empty']).optional().default('git'),
      computerId: IdSchema.nullable().optional(),
      gitUrl: z.string().nullable().optional(),
      branch: z.string().nullable().optional(),
      localPath: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
      subdirectory: z.string().nullable().optional(),
      allowInitScript: z.boolean().optional(),
      initSh: z.string().nullable().optional(),
      workdirCacheJson: z.string().nullable().optional(),
      credentialIds: z.array(IdSchema).optional(),
    }),
    raw,
  )
  const orm = db(ctx)
  if (p.repoType === 'git') {
    if (!p.gitUrl || p.localPath)
      throw new RpcError('InvalidParams', 'Git repo requires gitUrl and forbids localPath')
    const urlError = validateGitUrl(p.gitUrl)
    if (urlError) throw new RpcError('InvalidParams', urlError)
  } else if (p.repoType === 'local_path') {
    if (
      !p.computerId ||
      !p.localPath?.trim() ||
      p.gitUrl ||
      p.subdirectory ||
      p.allowInitScript ||
      p.initSh ||
      p.workdirCacheJson
    )
      throw new RpcError(
        'InvalidParams',
        'localPath repo requires computerId and localPath, and forbids Git and setup configuration',
      )
    await assertComputer(orm, p.computerId)
  } else {
    if (
      p.gitUrl ||
      p.localPath ||
      p.subdirectory ||
      p.allowInitScript ||
      p.initSh ||
      p.workdirCacheJson
    )
      throw new RpcError(
        'InvalidParams',
        'Empty repo forbids Git, localPath, subdirectory, and setup configuration',
      )
    if (p.computerId !== undefined && p.computerId !== null) await assertComputer(orm, p.computerId)
  }
  const validatedCredentialIds = await credentialIds(orm, p.credentialIds ?? [])
  const time = now()
  try {
    const [created] = await orm
      .insert(repos)
      .values({
        name: p.name,
        repoType: p.repoType,
        computerId: p.repoType === 'git' ? null : (p.computerId ?? null),
        gitUrl: p.gitUrl ?? null,
        branch: p.branch ?? 'main',
        localPath: p.localPath ?? null,
        description: p.description ?? null,
        subdirectory: p.subdirectory ?? null,
        allowInitScript: p.allowInitScript ?? false,
        initSh: p.initSh ?? null,
        workdirCacheJson: p.workdirCacheJson ?? null,
        credentialIds: validatedCredentialIds,
        createdAt: time,
        updatedAt: time,
      })
      .returning()
    if (!created) throw new Error('Repo insert returned no row')
    return repoRow(created)
  } catch (error) {
    throw mapPostgresError(error)
  }
}

const repoList: RpcHandler = async (ctx, raw) => {
  parse(z.object({}).strict(), raw)
  const rows = await db(ctx)
    .select()
    .from(repos)
    .where(and(ne(repos.repoType, 'systemTest'), isNull(repos.deletedAt)))
    .orderBy(asc(sql`lower(${repos.name})`), asc(repos.id))
  return {
    items: rows.map((row) => ({
      ...repoRow(row),
      initSource: row.initSh === null ? 'repo_file' : 'database',
      workdirCacheSource: row.workdirCacheJson === null ? 'repo_file' : 'database',
    })),
  }
}

const repoGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const row = await getRow(db(ctx), 'repos', p.id)
  if (!row || row.repoType === 'systemTest') objectNotFound('repo', p.id)
  return repoRow(row)
}

const repoUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      id: IdSchema,
      name: NameSchema.optional(),
      repoType: z.enum(['git', 'local_path', 'empty']).optional(),
      computerId: IdSchema.nullable().optional(),
      localPath: z.string().nullable().optional(),
      gitUrl: z.string().nullable().optional(),
      branch: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
      subdirectory: z.string().nullable().optional(),
      allowInitScript: z.boolean().optional(),
      initSh: z.string().nullable().optional(),
      workdirCacheJson: z.string().nullable().optional(),
      credentialIds: z.array(IdSchema).optional(),
    }),
    raw,
  )
  const orm = db(ctx)
  const current = await getRow(orm, 'repos', p.id)
  if (!current || current.deletedAt !== null) objectNotFound('repo', p.id)
  if (p.repoType !== undefined && p.repoType !== current.repoType)
    throw new RpcError('ImmutableField', 'repoType cannot be changed')
  const targetType = String(current.repoType)
  const targetLocalPath =
    p.localPath === undefined ? (current.localPath as string | null) : p.localPath
  const targetGitUrl = p.gitUrl === undefined ? (current.gitUrl as string | null) : p.gitUrl
  const targetComputerId =
    targetType === 'git'
      ? null
      : p.computerId === undefined
        ? (current.computerId as number | null)
        : p.computerId
  const targetSubdirectory =
    p.subdirectory === undefined ? (current.subdirectory as string | null) : p.subdirectory
  const targetAllowInitScript =
    p.allowInitScript === undefined ? current.allowInitScript === true : p.allowInitScript
  const targetInitSh = p.initSh === undefined ? (current.initSh as string | null) : p.initSh
  const targetWorkdirCacheJson =
    p.workdirCacheJson === undefined
      ? (current.workdirCacheJson as string | null)
      : p.workdirCacheJson
  if (targetType === 'local_path') {
    if (
      !targetComputerId ||
      !targetLocalPath?.trim() ||
      targetGitUrl ||
      targetSubdirectory ||
      targetAllowInitScript ||
      targetInitSh ||
      targetWorkdirCacheJson
    )
      throw new RpcError(
        'InvalidParams',
        'localPath repo requires computerId and localPath, and forbids Git and setup configuration',
      )
  } else if (targetType === 'git') {
    if (targetLocalPath || !targetGitUrl)
      throw new RpcError('InvalidParams', 'Git repo requires gitUrl and forbids localPath')
    const urlError = validateGitUrl(targetGitUrl)
    if (urlError) throw new RpcError('InvalidParams', urlError)
  } else if (
    targetGitUrl ||
    targetLocalPath ||
    targetSubdirectory ||
    targetAllowInitScript ||
    targetInitSh ||
    targetWorkdirCacheJson
  ) {
    throw new RpcError(
      'InvalidParams',
      'Empty repo forbids Git, localPath, subdirectory, and setup configuration',
    )
  }
  if (targetComputerId !== null) await assertComputer(orm, targetComputerId)
  let validatedCredentialIds: number[] | undefined
  if (p.credentialIds !== undefined) {
    const currentCredentialIds = new Set(numberArray(current.credentialIds))
    const addedCredentialIds = p.credentialIds.filter((id) => !currentCredentialIds.has(id))
    await credentialIds(orm, addedCredentialIds)
    validatedCredentialIds = [...new Set(p.credentialIds)]
  }
  const [updated] = await orm
    .update(repos)
    .set({
      ...(p.name !== undefined ? { name: p.name } : {}),
      ...(p.localPath !== undefined ? { localPath: p.localPath } : {}),
      ...(p.gitUrl !== undefined ? { gitUrl: p.gitUrl } : {}),
      ...(targetType === 'git'
        ? current.computerId === null && p.computerId === undefined
          ? {}
          : { computerId: null }
        : p.computerId !== undefined
          ? { computerId: p.computerId }
          : {}),
      ...(p.branch !== undefined ? { branch: p.branch ?? 'main' } : {}),
      ...(p.description !== undefined ? { description: p.description } : {}),
      ...(p.subdirectory !== undefined ? { subdirectory: p.subdirectory } : {}),
      ...(p.allowInitScript !== undefined ? { allowInitScript: p.allowInitScript } : {}),
      ...(p.initSh !== undefined ? { initSh: p.initSh } : {}),
      ...(p.workdirCacheJson !== undefined ? { workdirCacheJson: p.workdirCacheJson } : {}),
      ...(validatedCredentialIds !== undefined ? { credentialIds: validatedCredentialIds } : {}),
      updatedAt: now(),
    })
    .where(eq(repos.id, p.id))
    .returning()
  return repoRow(updated ?? objectNotFound('repo', p.id))
}

const repoDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const author = await Promise.resolve(resolveRequestAuthor(ctx))
  const at = Date.now()
  let result: { taskIds: number[]; temporaryCredentialDeletionFailed: boolean }
  try {
    result = await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx, changes) => {
      const [repo] = await tx.select().from(repos).where(eq(repos.id, p.id)).for('update')
      if (!repo || repo.repoType === 'systemTest' || repo.deletedAt !== null)
        objectNotFound('repo', p.id)
      const openTasks = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.repoId, p.id), eq(tasks.status, 'open')))
      for (const task of openTasks) {
        await lockTaskRows(tx, [task.id])
      }
      for (const task of openTasks) {
        const deleted = await deleteTemporaryCredentialContents(
          tx,
          ctx.deps.attachmentDir,
          task.id,
          at,
        )
        if (!deleted) return { taskIds: [], temporaryCredentialDeletionFailed: true }
      }
      for (const task of openTasks) {
        await closeTaskAndChainRecurring(tx, changes, task.id, at, author, true)
      }
      const [deleted] = await tx
        .update(repos)
        .set({ name: `${repo.name} #${repo.id}`, deletedAt: at, updatedAt: at })
        .where(and(eq(repos.id, p.id), isNull(repos.deletedAt)))
        .returning()
      if (!deleted) objectNotFound('repo', p.id)
      return {
        taskIds: openTasks.map((task) => task.id),
        temporaryCredentialDeletionFailed: false,
      }
    })
  } catch (error) {
    throw mapPostgresError(error)
  }
  if (result.temporaryCredentialDeletionFailed)
    throw new RpcError('InternalError', 'Temporary credential content deletion failed')
  for (const taskId of result.taskIds) ctx.deps.coordinator.enqueueTask(taskId)
  return { deleted: true }
}

export function registerRepoRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'repo/create': repoCreate,
    'repo/list': repoList,
    'repo/get': repoGet,
    'repo/update': repoUpdate,
    'repo/delete': repoDelete,
  }))
    register(method, handler)
}
