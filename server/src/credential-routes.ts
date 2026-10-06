import { and, asc, desc, eq, inArray, isNotNull, isNull, or } from 'drizzle-orm'
import { z } from 'zod'
import {
  type AuditFields,
  putChanged,
  recordAudit,
  recordAuditStandalone,
  requireAuditActor,
} from './audit.js'
import {
  assertComputer,
  assertRepo,
  getRow,
  IdSchema,
  NameSchema,
  objectNotFound,
  parse,
  type Register,
  sql,
  stamp,
} from './business-shared.js'
import { normalizeDisplayName, normalizeFileName } from './credential-file-name.js'
import type { ServerOrm } from './db/database.js'
import { credentialFiles, credentialRepos, credentials, repos, tasks, users } from './db/schema.js'
import { mapPostgresError } from './postgres-errors.js'
import type { RepoReadActor } from './repo-visibility.js'
import {
  canReadRepo,
  canUseRepo,
  manageableRepoIds,
  resolveRepoReadActor,
} from './repo-visibility.js'
import { assertHumanOrPrivileged, assertHumanOrPrivilegedOrDeclared } from './resource-access.js'
import { RpcError, type RpcHandler } from './rpc.js'
import type { SecretBox } from './secret-box.js'
import { SECRET_AAD } from './secret-fields.js'
import { mergeCredentialIds } from './task-credentials.js'

const MAX_FILES = 32
const MAX_FILE_BYTES = 100 * 1024
const MAX_ENV_TEXT_BYTES = 100 * 1024
const TEMPORARY_CREDENTIAL_INSTRUCTIONS = '临时凭证仅在本任务内使用，任务关闭后自动删除。'
const AUDIT_TEXT_MAX = 1000

/** 审计里非敏感文本的存储上限（只截断存储，不截断比较）。 */
function auditText(value: string): string {
  return value.length > AUDIT_TEXT_MAX ? value.slice(0, AUDIT_TEXT_MAX) : value
}

type FileWrite = {
  name: string
  content: string
  contentEncoding: 'utf8' | 'base64'
  sizeBytes: number
}
type Transaction = Parameters<Parameters<ServerOrm['transaction']>[0]>[0]
type CredentialRow = Record<string, unknown>
type HandlerCtx = Parameters<RpcHandler>[0]

const credentialFilesSchema = z
  .array(
    z.object({
      name: z.string().min(1),
      content: z.string(),
      contentEncoding: z.enum(['utf8', 'base64']),
    }),
  )
  .optional()

/**
 * 编辑时的文件增量（§4.11）：有 id 改该文件；无 id 按规范化名 upsert（已有同名 → 更新那一行）。
 * removeFiles 按 id 删除。
 */
const upsertFileSchema = z
  .object({
    id: IdSchema.optional(),
    name: z.string().min(1).optional(),
    content: z.string().optional(),
    contentEncoding: z.enum(['utf8', 'base64']).optional(),
  })
  .superRefine((item, ctx) => {
    if (item.id === undefined) {
      if (
        item.name === undefined ||
        item.content === undefined ||
        item.contentEncoding === undefined
      )
        ctx.addIssue({ code: 'custom', message: '新增文件需要 name/content/contentEncoding' })
    } else if (item.name === undefined && item.content === undefined) {
      ctx.addIssue({ code: 'custom', message: '更新文件至少需要 name 或 content' })
    }
    if (item.content !== undefined && item.contentEncoding === undefined)
      ctx.addIssue({ code: 'custom', message: 'content 必须同时提供 contentEncoding' })
  })
const upsertFilesSchema = z.array(upsertFileSchema).optional()
const removeFilesSchema = z.array(z.object({ id: IdSchema })).optional()

/** 创建：新凭证，envText 为普通字符串（空串即空值，无歧义）。 */
const credentialSchema = {
  name: NameSchema.optional(),
  description: z.string().optional(),
  instructions: z.string().optional(),
  envText: z.string().optional(),
  files: credentialFilesSchema,
}

/**
 * 编辑（save/update）：envText 只表达「改 / 不改」。
 * 省略=不改；null=清空；非空=覆盖；''=忽略（升级窗口期旧端会误发，不覆盖不报错）。
 */
const credentialWriteSchema = {
  name: NameSchema.optional(),
  description: z.string().optional(),
  instructions: z.string().optional(),
  envText: z.string().nullable().optional(),
  files: credentialFilesSchema,
  upsertFiles: upsertFilesSchema,
  removeFiles: removeFilesSchema,
}

function validateEnvText(envText: string | null | undefined) {
  if (typeof envText === 'string' && Buffer.byteLength(envText, 'utf8') > MAX_ENV_TEXT_BYTES)
    throw new RpcError('InvalidParams', 'envText 超过 100 KiB')
}

/** 归一化 envText 写入意图；返回 undefined 表示本次不写 envText。 */
function resolveEnvTextWrite(envText: string | null | undefined): string | undefined {
  if (envText === undefined || envText === '') return undefined
  if (envText === null) return ''
  return envText
}

/** 升级窗口期旧端会误发空串 envText；忽略并留一条 info 日志，便于运维观察。 */
function logIgnoredEmptyEnvText(credentialId: number, envText: string | null | undefined) {
  if (envText !== '') return
  console.info(
    JSON.stringify({
      level: 'info',
      component: 'credential',
      kind: 'envText.empty_ignored',
      credentialId,
    }),
  )
}

/** 内容校验（base64 严格校验 + 100 KiB 上限）；返回解码后字节数。createTemporary 与 fileWrites 共用。 */
function validateFileContent(content: string, contentEncoding: 'utf8' | 'base64'): number {
  let sizeBytes: number
  if (contentEncoding === 'base64') {
    const decoded = Buffer.from(content, 'base64')
    if (decoded.toString('base64') !== content)
      throw new RpcError('InvalidParams', '凭证文件不是有效的 base64')
    sizeBytes = decoded.length
  } else sizeBytes = Buffer.byteLength(content, 'utf8')
  if (sizeBytes > MAX_FILE_BYTES) throw new RpcError('InvalidParams', '凭证文件超过 100 KiB')
  return sizeBytes
}

function fileWrites(
  files: Array<{ name: string; content: string; contentEncoding: 'utf8' | 'base64' }> | undefined,
): FileWrite[] | undefined {
  if (files === undefined) return undefined
  if (files.length > MAX_FILES) throw new RpcError('InvalidParams', '凭证文件过多')
  const names = new Set<string>()
  return files.map((file) => {
    const name = normalizeFileName(file.name)
    if (names.has(name)) throw new RpcError('InvalidParams', '凭证文件名重复')
    names.add(name)
    return { ...file, name, sizeBytes: validateFileContent(file.content, file.contentEncoding) }
  })
}

async function replaceFiles(
  db: Transaction,
  credentialId: number,
  files: FileWrite[],
  time: number,
  box: SecretBox,
): Promise<boolean> {
  let changed = false
  const existing = await db
    .select()
    .from(credentialFiles)
    .where(eq(credentialFiles.credentialId, credentialId))
  const byName = new Map(existing.map((file) => [file.name, file]))
  const keep = new Set(files.map((file) => file.name))
  for (const file of files) {
    const current = byName.get(file.name)
    if (!current) {
      changed = true
      await db.insert(credentialFiles).values({
        credentialId,
        name: file.name,
        content: box.seal(SECRET_AAD.credentialFilesContent, file.content),
        contentEncoding: file.contentEncoding,
        sizeBytes: file.sizeBytes,
        createdAt: time,
        updatedAt: time,
      })
    } else if (
      box.contentChanged(SECRET_AAD.credentialFilesContent, current.content, file.content) ||
      current.contentEncoding !== file.contentEncoding
    ) {
      changed = true
      await db
        .update(credentialFiles)
        .set({
          content: box.seal(SECRET_AAD.credentialFilesContent, file.content),
          contentEncoding: file.contentEncoding,
          sizeBytes: file.sizeBytes,
          updatedAt: time,
        })
        .where(eq(credentialFiles.id, current.id))
    }
  }
  const removeIds = existing.filter((file) => !keep.has(file.name)).map((file) => file.id)
  if (removeIds.length > 0) changed = true
  for (const id of removeIds) await db.delete(credentialFiles).where(eq(credentialFiles.id, id))
  return changed
}

type UpsertFileInput = {
  id?: number | undefined
  name?: string | undefined
  content?: string | undefined
  contentEncoding?: 'utf8' | 'base64' | undefined
}
type CredentialWrite = {
  files?: Array<{ name: string; content: string; contentEncoding: 'utf8' | 'base64' }> | undefined
  upsertFiles?: UpsertFileInput[] | undefined
  removeFiles?: Array<{ id: number }> | undefined
}

/**
 * 持久凭证文件增量（§4.11）：先按 id 删，再 upsert。有 id 改该行（保留 id，改名一等公民）；
 * 无 id 按规范化名 upsert（已有同名 → 更新那一行）。同一请求重复操作/重名 → InvalidParams，不静默后者胜。
 */
async function applyFileChanges(
  db: Transaction,
  credentialId: number,
  upsertFiles: UpsertFileInput[],
  removeFiles: Array<{ id: number }>,
  time: number,
  box: SecretBox,
): Promise<boolean> {
  let changed = false
  const existing = await db
    .select({
      id: credentialFiles.id,
      name: credentialFiles.name,
      content: credentialFiles.content,
      contentEncoding: credentialFiles.contentEncoding,
    })
    .from(credentialFiles)
    .where(eq(credentialFiles.credentialId, credentialId))
  const byId = new Map(existing.map((file) => [Number(file.id), file]))
  const byName = new Map(existing.map((file) => [normalizeFileName(String(file.name)), file]))
  const touchedIds = new Set<number>()
  const batchNames = new Set<string>()
  for (const { id } of removeFiles) {
    const cur = byId.get(Number(id))
    if (!cur) throw new RpcError('InvalidParams', `文件 id 不存在：${id}`)
    if (touchedIds.has(Number(id))) throw new RpcError('InvalidParams', `同一文件重复操作：${id}`)
    touchedIds.add(Number(id))
    await db.delete(credentialFiles).where(eq(credentialFiles.id, Number(id)))
    byId.delete(Number(id))
    byName.delete(normalizeFileName(String(cur.name)))
    changed = true
  }
  for (const item of upsertFiles) {
    const target =
      item.id !== undefined ? byId.get(Number(item.id)) : byName.get(normalizeFileName(item.name!))
    if (item.id !== undefined && !target)
      throw new RpcError('InvalidParams', `文件 id 不存在：${item.id}`)
    if (item.id === undefined) {
      const name = normalizeFileName(item.name!)
      if (batchNames.has(name))
        throw new RpcError('InvalidParams', `同一请求重复文件名：${item.name}`)
      batchNames.add(name)
    }
    if (target) {
      const id = Number(target.id)
      if (touchedIds.has(id))
        throw new RpcError('InvalidParams', `同一文件重复操作：${item.name ?? id}`)
      touchedIds.add(id)
      const oldName = normalizeFileName(String(target.name))
      const nextName = item.name !== undefined ? normalizeFileName(item.name) : oldName
      const collide = byName.get(nextName)
      if (collide && Number(collide.id) !== id)
        throw new RpcError('InvalidParams', `文件名已存在：${nextName}`)
      if (nextName !== oldName) changed = true
      const patch: Record<string, unknown> = { name: nextName, updatedAt: time }
      if (item.content !== undefined) {
        const sizeBytes = validateFileContent(item.content, item.contentEncoding!)
        if (
          box.contentChanged(
            SECRET_AAD.credentialFilesContent,
            String(target.content),
            item.content,
          ) ||
          String(target.contentEncoding) !== item.contentEncoding
        )
          changed = true
        patch.content = box.seal(SECRET_AAD.credentialFilesContent, item.content)
        patch.contentEncoding = item.contentEncoding!
        patch.sizeBytes = sizeBytes
      }
      await db.update(credentialFiles).set(patch).where(eq(credentialFiles.id, id))
      byName.delete(oldName)
      byName.set(nextName, { ...target, name: nextName })
    } else {
      const name = normalizeFileName(item.name!)
      const sizeBytes = validateFileContent(item.content!, item.contentEncoding!)
      const [row] = await db
        .insert(credentialFiles)
        .values({
          credentialId,
          name,
          content: box.seal(SECRET_AAD.credentialFilesContent, item.content!),
          contentEncoding: item.contentEncoding!,
          sizeBytes,
          createdAt: time,
          updatedAt: time,
        })
        .returning({ id: credentialFiles.id })
      if (!row) throw new Error('Credential file insert returned no row')
      byName.set(name, {
        id: row.id,
        name,
        content: '',
        contentEncoding: item.contentEncoding!,
      })
      changed = true
    }
  }
  if (byName.size > MAX_FILES) throw new RpcError('InvalidParams', '凭证文件过多')
  return changed
}

/** files（整表）与 upsertFiles/removeFiles（增量）互斥；编辑 handler 共用。 */
async function applyWriteFileOps(
  db: Transaction,
  credentialId: number,
  p: CredentialWrite,
  files: FileWrite[] | undefined,
  time: number,
  box: SecretBox,
): Promise<boolean> {
  const hasIncremental = p.upsertFiles !== undefined || p.removeFiles !== undefined
  if (files !== undefined && hasIncremental)
    throw new RpcError('InvalidParams', 'files 与 upsertFiles/removeFiles 互斥')
  if (files !== undefined) return replaceFiles(db, credentialId, files, time, box)
  if (hasIncremental)
    return applyFileChanges(db, credentialId, p.upsertFiles ?? [], p.removeFiles ?? [], time, box)
  return false
}

async function requireActor(ctx: HandlerCtx): Promise<RepoReadActor> {
  const actor = await resolveRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  return actor
}

async function actorUserId(ctx: HandlerCtx, orm: ServerOrm): Promise<number | null> {
  if (ctx.humanPrincipal) return ctx.humanPrincipal.userId
  if (ctx.agentPrincipal)
    return Number((await assertComputer(orm, ctx.agentPrincipal.computerId)).ownerUserId)
  return null
}

async function activeCredential(orm: ServerOrm, id: number): Promise<CredentialRow> {
  const credential = await getRow(orm, 'credentials', id)
  if (!credential || credential.deletedAt !== null) objectNotFound('credential', id)
  return credential
}

function scopeOf(credential: CredentialRow): 'personal' | 'repo' | 'task' {
  if (credential.taskId !== null && credential.taskId !== undefined) return 'task'
  return credential.repoId === null ? 'personal' : 'repo'
}

/** task 凭证只读：save/update 在任何权限/超管判定之前显式拒绝（含超管）。 */
function assertNotTaskScoped(credential: CredentialRow): void {
  if (scopeOf(credential) === 'task')
    throw new RpcError('InvalidParams', '任务凭证只读，不支持修改')
}

async function canManageCredential(
  orm: ServerOrm,
  actor: RepoReadActor,
  credential: CredentialRow,
): Promise<boolean> {
  if (scopeOf(credential) === 'task') return false
  if (actor.isSuperAdmin) return true
  if (credential.repoId === null) return Number(credential.ownerUserId) === actor.userId
  return canUseRepo(orm, actor, Number(credential.repoId))
}

async function assertCanManage(
  orm: ServerOrm,
  actor: RepoReadActor,
  credential: CredentialRow,
): Promise<void> {
  if (!(await canManageCredential(orm, actor, credential)))
    throw new RpcError('PermissionDenied', '你没有管理该凭证的权限')
}

/** owner 失效（个人被禁用/删除，或归属库被删）→ 冻结：非超管不可管理、不可用。 */
async function assertNotFrozen(
  orm: ServerOrm,
  actor: RepoReadActor,
  credential: CredentialRow,
): Promise<void> {
  if (!actor.isSuperAdmin && (await frozenState(orm, credential)))
    throw new RpcError('PermissionDenied', '该凭证已冻结，只有超级管理员可以处理')
}

async function frozenState(orm: ServerOrm, credential: CredentialRow): Promise<boolean> {
  if (credential.repoId === null) {
    if (credential.ownerUserId === null) return true
    const [owner] = await orm
      .select({ status: users.status })
      .from(users)
      .where(eq(users.id, Number(credential.ownerUserId)))
      .limit(1)
    return owner === undefined || owner.status !== 'active'
  }
  const [repo] = await orm
    .select({ deletedAt: repos.deletedAt })
    .from(repos)
    .where(eq(repos.id, Number(credential.repoId)))
    .limit(1)
  return repo === undefined || repo.deletedAt !== null
}

type OwnerMaps = {
  usersById: Map<number, { name: string; status: string }>
  reposById: Map<number, { name: string; deletedAt: number | null }>
  tasksById: Map<number, string>
  managing: Set<number>
}

async function ownerMaps(
  orm: ServerOrm,
  actor: RepoReadActor,
  rows: CredentialRow[],
): Promise<OwnerMaps> {
  const userIds = [
    ...new Set(rows.map((row) => row.ownerUserId).filter((v): v is number => v !== null)),
  ]
  const repoIds = [...new Set(rows.map((row) => row.repoId).filter((v): v is number => v !== null))]
  const taskIds = [
    ...new Set(
      rows
        .map((row) => row.taskId)
        .filter((v): v is number => v !== null && v !== undefined)
        .map((v) => Number(v)),
    ),
  ]
  const [userRows, repoRows, taskRows, managing] = await Promise.all([
    userIds.length
      ? orm
          .select({ id: users.id, displayName: users.displayName, status: users.status })
          .from(users)
          .where(inArray(users.id, userIds))
      : Promise.resolve([]),
    repoIds.length
      ? orm
          .select({ id: repos.id, name: repos.name, deletedAt: repos.deletedAt })
          .from(repos)
          .where(inArray(repos.id, repoIds))
      : Promise.resolve([]),
    taskIds.length
      ? orm
          .select({ id: tasks.id, title: tasks.title })
          .from(tasks)
          .where(inArray(tasks.id, taskIds))
      : Promise.resolve([]),
    actor.isSuperAdmin ? Promise.resolve(new Set<number>()) : manageableRepoIds(orm, actor),
  ])
  return {
    usersById: new Map(
      userRows.map((row) => [Number(row.id), { name: row.displayName, status: row.status }]),
    ),
    reposById: new Map(
      repoRows.map((row) => [
        Number(row.id),
        { name: row.name, deletedAt: row.deletedAt === null ? null : Number(row.deletedAt) },
      ]),
    ),
    tasksById: new Map(taskRows.map((row) => [Number(row.id), String(row.title)])),
    managing,
  }
}

function credentialSummary(
  row: CredentialRow,
  maps: OwnerMaps,
  actor: RepoReadActor,
  responsibleAuto: boolean,
  files: Array<Record<string, unknown>>,
  box: SecretBox,
) {
  const ownerUserId = row.ownerUserId === null ? null : Number(row.ownerUserId)
  const ownerRepoId = row.repoId === null ? null : Number(row.repoId)
  const ownerTaskId = row.taskId === null || row.taskId === undefined ? null : Number(row.taskId)
  const ownerUser = ownerUserId === null ? undefined : maps.usersById.get(ownerUserId)
  const ownerRepo = ownerRepoId === null ? undefined : maps.reposById.get(ownerRepoId)
  // task 凭证不进 frozenState：owner/repo 皆空会被误判为「已冻结」，只读展示/物化不依赖它。
  const frozen =
    ownerTaskId !== null
      ? false
      : ownerRepoId === null
        ? ownerUser === undefined || ownerUser.status !== 'active'
        : ownerRepo === undefined || ownerRepo.deletedAt !== null
  const canManage =
    ownerTaskId !== null
      ? false
      : actor.isSuperAdmin
        ? true
        : frozen
          ? false
          : ownerRepoId === null
            ? ownerUserId === actor.userId
            : maps.managing.has(ownerRepoId)
  return {
    id: Number(row.id),
    name: String(row.name),
    description: String(row.description),
    instructions: String(row.instructions),
    envConfigured: box.open(SECRET_AAD.credentialsEnvText, String(row.envText)).length > 0,
    repoId: ownerRepoId,
    ownerRepoId,
    ownerRepoName: ownerRepo?.name ?? null,
    ownerUserId,
    ownerName: ownerUser?.name ?? null,
    scope: ownerTaskId !== null ? 'task' : ownerRepoId === null ? 'personal' : 'repo',
    taskId: ownerTaskId,
    taskTitle: ownerTaskId === null ? null : (maps.tasksById.get(ownerTaskId) ?? null),
    autoMaterialize: responsibleAuto,
    canManage,
    canDelete: ownerTaskId !== null ? true : canManage,
    frozen,
    files,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  }
}

async function summariesFor(
  orm: ServerOrm,
  actor: RepoReadActor,
  rows: CredentialRow[],
  box: SecretBox,
) {
  if (rows.length === 0) return []
  const maps = await ownerMaps(orm, actor, rows)
  const ids = rows.map((row) => Number(row.id))
  const responsibleByCred = new Map(
    rows.map((row) => [Number(row.id), row.repoId === null ? null : Number(row.repoId)]),
  )
  const [fileRows, repoRows] = await Promise.all([
    orm
      .select({
        id: credentialFiles.id,
        credentialId: credentialFiles.credentialId,
        name: credentialFiles.name,
        contentEncoding: credentialFiles.contentEncoding,
        sizeBytes: credentialFiles.sizeBytes,
        createdAt: credentialFiles.createdAt,
        updatedAt: credentialFiles.updatedAt,
      })
      .from(credentialFiles)
      .where(inArray(credentialFiles.credentialId, ids))
      .orderBy(asc(credentialFiles.name)),
    orm
      .select({
        credentialId: credentialRepos.credentialId,
        repoId: credentialRepos.repoId,
        autoMaterialize: credentialRepos.autoMaterialize,
      })
      .from(credentialRepos)
      .where(inArray(credentialRepos.credentialId, ids)),
  ])
  const filesById = new Map<number, Array<Record<string, unknown>>>()
  for (const file of fileRows) {
    const list = filesById.get(Number(file.credentialId)) ?? []
    list.push({
      id: Number(file.id),
      name: String(file.name),
      contentEncoding: String(file.contentEncoding),
      sizeBytes: Number(file.sizeBytes),
      createdAt: Number(file.createdAt),
      updatedAt: Number(file.updatedAt),
    })
    filesById.set(Number(file.credentialId), list)
  }
  const autoByCred = new Map<number, boolean>()
  for (const repoRow of repoRows) {
    const credId = Number(repoRow.credentialId)
    if (responsibleByCred.get(credId) === Number(repoRow.repoId))
      autoByCred.set(credId, repoRow.autoMaterialize === true)
  }
  return rows.map((row) =>
    credentialSummary(
      row,
      maps,
      actor,
      autoByCred.get(Number(row.id)) ?? false,
      filesById.get(Number(row.id)) ?? [],
      box,
    ),
  )
}

async function summaryById(orm: ServerOrm, actor: RepoReadActor, id: number, box: SecretBox) {
  const row = await activeCredential(orm, id)
  const [summary] = await summariesFor(orm, actor, [row], box)
  return summary
}

async function accessList(orm: ServerOrm, credentialId: number, responsibleRepoId: number) {
  const rows = await orm
    .select({ repoId: credentialRepos.repoId, autoMaterialize: credentialRepos.autoMaterialize })
    .from(credentialRepos)
    .where(eq(credentialRepos.credentialId, credentialId))
    .orderBy(asc(credentialRepos.repoId))
  const repoIds = rows.map((row) => Number(row.repoId))
  const repoRows = repoIds.length
    ? await orm
        .select({ id: repos.id, name: repos.name })
        .from(repos)
        .where(inArray(repos.id, repoIds))
    : []
  const nameById = new Map(repoRows.map((row) => [Number(row.id), row.name]))
  return rows.map((row) => ({
    repoId: Number(row.repoId),
    repoName: nameById.get(Number(row.repoId)) ?? null,
    autoMaterialize: row.autoMaterialize === true,
    isResponsible: Number(row.repoId) === responsibleRepoId,
  }))
}

const credentialCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      ...credentialSchema,
      name: NameSchema,
      repoId: IdSchema.optional(),
      autoMaterialize: z.boolean().optional(),
    }),
    raw,
  )
  validateEnvText(p.envText)
  const files = fileWrites(p.files) ?? []
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  const box = ctx.deps.secretBox
  const auditActor = await requireAuditActor(ctx)
  const creatorUserId = await actorUserId(ctx, orm)
  // 创建不需要特权（Boss 221526）。Agent 不带 repoId 时创建「任务作用域凭证」并自动并入当前任务，
  // 只能建当前任务 / 当前任务所属代码库的凭证，跨库拒绝（Boss 221536）。
  const agentTaskId = ctx.agentPrincipal?.taskId ?? null
  let agentTaskRepoId: number | null = null
  if (agentTaskId !== null) {
    const [task] = await orm
      .select({ repoId: tasks.repoId })
      .from(tasks)
      .where(eq(tasks.id, agentTaskId))
      .limit(1)
    if (!task) objectNotFound('task', agentTaskId)
    agentTaskRepoId = Number(task.repoId)
  }
  let ownerUserId: number | null = null
  let repoId: number | null = null
  let taskId: number | null = null
  // 自动带上唯一入口在代码库凭证区：创建时不接受开启。
  if (p.autoMaterialize === true)
    throw new RpcError('InvalidParams', '自动带上已移到代码库凭证区设置')
  if (p.repoId === undefined) {
    if (agentTaskId !== null) {
      taskId = agentTaskId
    } else {
      if (creatorUserId === null) throw new RpcError('AuthenticationRequired', '需要登录')
      ownerUserId = creatorUserId
    }
  } else {
    await assertRepo(orm, p.repoId)
    if (agentTaskId !== null && p.repoId !== agentTaskRepoId)
      throw new RpcError('PermissionDenied', '只能为当前任务所属代码库创建凭证')
    if (!(await canUseRepo(orm, actor, p.repoId)))
      throw new RpcError('PermissionDenied', '你没有管理该代码库凭证的权限')
    repoId = p.repoId
  }
  const displayName = normalizeDisplayName(p.name)
  const time = stamp()
  let credentialId: number
  try {
    credentialId = await orm.transaction(async (tx) => {
      // 锁任务行，保证新凭证 id 原子并入 credentialIds（对齐 createTemporary）。
      let lockedCredentialIds: number[] | null = null
      if (agentTaskId !== null) {
        const [locked] = await tx
          .select({
            credentialIds: tasks.credentialIds,
            status: tasks.status,
            repoId: tasks.repoId,
          })
          .from(tasks)
          .where(eq(tasks.id, agentTaskId))
          .for('update')
        if (!locked) objectNotFound('task', agentTaskId)
        if (locked.status !== 'open') throw new RpcError('ObjectInUse', '任务已关闭，无法创建凭证')
        // 创建即并入任务声明集，读侧 assertCanReadCredential 也要求 canReadRepo；
        // 这里同判，保证「能创建 = 能查看」，且 Owner 失权后不能再写入凭证。
        if (!(await canReadRepo(tx, actor, Number(locked.repoId))))
          throw new RpcError('PermissionDenied', '你没有访问该任务所属代码库的权限')
        lockedCredentialIds = locked.credentialIds
      }
      const [created] = await tx
        .insert(credentials)
        .values({
          name: displayName,
          description: p.description ?? '',
          instructions: p.instructions ?? '',
          envText: box.seal(SECRET_AAD.credentialsEnvText, p.envText ?? ''),
          ownerUserId,
          repoId,
          taskId,
          createdByUserId: creatorUserId,
          createdAt: time,
          updatedAt: time,
        })
        .returning({ id: credentials.id })
      if (!created) throw new Error('Credential insert returned no row')
      await replaceFiles(tx, created.id, files, time, box)
      if (repoId !== null)
        await tx.insert(credentialRepos).values({
          credentialId: created.id,
          repoId,
          autoMaterialize: false,
          createdAt: time,
          updatedAt: time,
        })
      if (agentTaskId !== null && lockedCredentialIds !== null) {
        await tx
          .update(tasks)
          .set({
            credentialIds: mergeCredentialIds(lockedCredentialIds, [created.id]),
            updatedAt: time,
          })
          .where(eq(tasks.id, agentTaskId))
      }
      await recordAudit(tx, {
        action: 'credential/create',
        targetType: 'credential',
        targetId: created.id,
        targetName: displayName,
        actor: auditActor,
        after: { name: displayName, ownerUserId, repoId, ...(taskId === null ? {} : { taskId }) },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      return created.id
    })
  } catch (error) {
    throw mapPostgresError(error)
  }
  return summaryById(orm, actor, credentialId, box)
}

const credentialList: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ repoId: IdSchema.optional() }), raw)
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  const box = ctx.deps.secretBox
  if (p.repoId !== undefined) {
    if (!(await canReadRepo(orm, actor, p.repoId)))
      throw new RpcError('PermissionDenied', '你没有访问该代码库的权限，请联系负责人')
    const repoRows = await orm
      .select({
        credentialId: credentialRepos.credentialId,
        autoMaterialize: credentialRepos.autoMaterialize,
      })
      .from(credentialRepos)
      .innerJoin(credentials, eq(credentials.id, credentialRepos.credentialId))
      .where(and(eq(credentialRepos.repoId, p.repoId), isNull(credentials.deletedAt)))
      .orderBy(asc(credentials.id))
    const ids = repoRows.map((row) => Number(row.credentialId))
    const rows = ids.length
      ? await orm.select().from(credentials).where(inArray(credentials.id, ids))
      : []
    const summaries = await summariesFor(orm, actor, rows, box)
    const byId = new Map(summaries.map((summary) => [summary.id, summary]))
    const autoById = new Map(
      repoRows.map((row) => [Number(row.credentialId), row.autoMaterialize === true]),
    )
    // 代码库凭证区的管理权以「本库」为准（负责库/成员/超管），不是凭证归属库的管理权。
    const canManageThisRepo = actor.isSuperAdmin || (await canUseRepo(orm, actor, p.repoId))
    return {
      items: ids.map((id) => {
        const summary = byId.get(id)
        if (!summary) throw new Error('Credential summary missing')
        return {
          ...summary,
          canManage: canManageThisRepo,
          autoMaterialize: autoById.get(id) ?? false,
          shared: summary.ownerRepoId !== p.repoId,
        }
      }),
    }
  }
  let rows: CredentialRow[]
  if (actor.isSuperAdmin) {
    rows = await orm
      .select()
      .from(credentials)
      .where(isNull(credentials.deletedAt))
      .orderBy(desc(credentials.createdAt))
  } else {
    const managing = [...(await manageableRepoIds(orm, actor))]
    // task 凭证只看自己上传的，且要求任务所属库仍在当前 manageableRepoIds 内：
    // 作者被移出库后列表不再显示，避免“列表可见、点进 403”（reviewer 214163）。
    const taskIdsInManaging = managing.length
      ? (await orm.select({ id: tasks.id }).from(tasks).where(inArray(tasks.repoId, managing))).map(
          (row) => Number(row.id),
        )
      : []
    rows = await orm
      .select()
      .from(credentials)
      .where(
        and(
          isNull(credentials.deletedAt),
          or(
            eq(credentials.ownerUserId, actor.userId),
            managing.length ? inArray(credentials.repoId, managing) : eq(credentials.id, -1),
            taskIdsInManaging.length
              ? and(
                  isNotNull(credentials.taskId),
                  eq(credentials.createdByUserId, actor.userId),
                  inArray(credentials.taskId, taskIdsInManaging),
                )
              : eq(credentials.id, -1),
          ),
        ),
      )
      .orderBy(desc(credentials.createdAt))
  }
  return { items: await summariesFor(orm, actor, rows, box) }
}

/** credential/get 与 credential/save 共用的元数据 detail（无 envText / 文件正文；明文只在 credential/reveal）。 */
async function detailResponse(
  orm: ServerOrm,
  actor: RepoReadActor,
  row: CredentialRow,
  box: SecretBox,
) {
  const id = Number(row.id)
  const files = await orm
    .select({
      id: credentialFiles.id,
      name: credentialFiles.name,
      contentEncoding: credentialFiles.contentEncoding,
      sizeBytes: credentialFiles.sizeBytes,
      createdAt: credentialFiles.createdAt,
      updatedAt: credentialFiles.updatedAt,
    })
    .from(credentialFiles)
    .where(eq(credentialFiles.credentialId, id))
    .orderBy(asc(credentialFiles.name))
  const maps = await ownerMaps(orm, actor, [row])
  const ownerRepoId = row.repoId === null ? null : Number(row.repoId)
  const autoRows =
    ownerRepoId === null
      ? []
      : await orm
          .select({ autoMaterialize: credentialRepos.autoMaterialize })
          .from(credentialRepos)
          .where(and(eq(credentialRepos.credentialId, id), eq(credentialRepos.repoId, ownerRepoId)))
          .limit(1)
  return {
    ...credentialSummary(
      row,
      maps,
      actor,
      autoRows[0]?.autoMaterialize === true,
      files.map((file) => ({
        id: Number(file.id),
        name: String(file.name),
        contentEncoding: String(file.contentEncoding),
        sizeBytes: Number(file.sizeBytes),
        createdAt: Number(file.createdAt),
        updatedAt: Number(file.updatedAt),
      })),
      box,
    ),
    access: ownerRepoId === null ? [] : await accessList(orm, id, ownerRepoId),
  }
}

/** credential/get 与 credential/reveal 共用的读取权限与冻结判定。 */
async function assertCanReadCredential(orm: ServerOrm, actor: RepoReadActor, row: CredentialRow) {
  const id = Number(row.id)
  const scope = scopeOf(row)
  // task 分支必须在超管分支之前：task 凭证读权限只按任务所属库 canReadRepo。
  if (scope === 'task') {
    const [task] = await orm
      .select({ repoId: tasks.repoId })
      .from(tasks)
      .where(eq(tasks.id, Number(row.taskId)))
      .limit(1)
    if (!task) objectNotFound('credential', id)
    if (!(await canReadRepo(orm, actor, Number(task.repoId))))
      throw new RpcError('PermissionDenied', '你没有访问该凭证的权限')
    return
  }
  let allowed = actor.isSuperAdmin
  if (!allowed) {
    if (scope === 'personal') {
      allowed = Number(row.ownerUserId) === actor.userId
    } else {
      const accessRows = await orm
        .select({ repoId: credentialRepos.repoId })
        .from(credentialRepos)
        .where(eq(credentialRepos.credentialId, id))
      for (const access of accessRows) {
        if (await canReadRepo(orm, actor, Number(access.repoId))) {
          allowed = true
          break
        }
      }
    }
  }
  if (!allowed) throw new RpcError('PermissionDenied', '你没有访问该凭证的权限')
  const frozen = await frozenState(orm, row)
  if (frozen && !actor.isSuperAdmin) throw new RpcError('PermissionDenied', '该凭证已冻结')
}

const credentialGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  await assertHumanOrPrivilegedOrDeclared(ctx, p.id)
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  const row = await activeCredential(orm, p.id)
  await assertCanReadCredential(orm, actor, row)
  return detailResponse(orm, actor, row, ctx.deps.secretBox)
}

/** 唯一明文出口：envText + 文件正文；权限与 get 一致。 */
const credentialReveal: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  await assertHumanOrPrivilegedOrDeclared(ctx, p.id)
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  const box = ctx.deps.secretBox
  const auditActor = await requireAuditActor(ctx)
  const row = await activeCredential(orm, p.id)
  await assertCanReadCredential(orm, actor, row)
  const files = await orm
    .select({
      id: credentialFiles.id,
      name: credentialFiles.name,
      content: credentialFiles.content,
      contentEncoding: credentialFiles.contentEncoding,
    })
    .from(credentialFiles)
    .where(eq(credentialFiles.credentialId, p.id))
    .orderBy(asc(credentialFiles.name))
  const payload = {
    id: Number(row.id),
    envText: box.open(SECRET_AAD.credentialsEnvText, String(row.envText)),
    files: files.map((file) => ({
      id: Number(file.id),
      name: String(file.name),
      content: box.open(SECRET_AAD.credentialFilesContent, String(file.content)),
      contentEncoding: String(file.contentEncoding),
    })),
    updatedAt: Number(row.updatedAt),
  }
  await recordAuditStandalone(orm, {
    action: 'credential/reveal',
    targetType: 'credential',
    targetId: p.id,
    targetName: String(row.name),
    actor: auditActor,
    after: {},
    sourceIp: ctx.sourceIp ?? null,
    requestId: ctx.requestId,
  })
  return payload
}

const credentialUpdate: RpcHandler = async (ctx, raw) => {
  await assertHumanOrPrivileged(ctx)
  const p = parse(
    z.object({
      id: IdSchema,
      ...credentialWriteSchema,
      repoId: IdSchema.optional().nullable(),
      autoMaterialize: z.boolean().optional(),
    }),
    raw,
  )
  validateEnvText(p.envText)
  const nextEnvPlain = resolveEnvTextWrite(p.envText)
  const nextDisplayName = p.name === undefined ? undefined : normalizeDisplayName(p.name)
  logIgnoredEmptyEnvText(p.id, p.envText)
  if (
    p.name === undefined &&
    p.description === undefined &&
    p.instructions === undefined &&
    nextEnvPlain === undefined &&
    p.files === undefined &&
    p.upsertFiles === undefined &&
    p.removeFiles === undefined &&
    p.repoId === undefined &&
    p.autoMaterialize === undefined
  )
    throw new RpcError('InvalidParams', '请求内容为空')
  const files = fileWrites(p.files)
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  const box = ctx.deps.secretBox
  const auditActor = await requireAuditActor(ctx)
  const current = await activeCredential(orm, p.id)
  assertNotTaskScoped(current)
  await assertCanManage(orm, actor, current)
  await assertNotFrozen(orm, actor, current)
  const sealedEnvText =
    nextEnvPlain !== undefined &&
    box.contentChanged(SECRET_AAD.credentialsEnvText, String(current.envText), nextEnvPlain)
      ? box.seal(SECRET_AAD.credentialsEnvText, nextEnvPlain)
      : undefined
  if (
    p.repoId !== undefined &&
    p.repoId !== (current.repoId === null ? null : Number(current.repoId))
  )
    throw new RpcError('ImmutableField', '凭证归属不可修改；请使用 credential/save')
  if (p.autoMaterialize !== undefined) {
    const responsibleRepoId = current.repoId === null ? null : Number(current.repoId)
    const [responsible] =
      responsibleRepoId === null
        ? []
        : await orm
            .select({ autoMaterialize: credentialRepos.autoMaterialize })
            .from(credentialRepos)
            .where(
              and(
                eq(credentialRepos.credentialId, p.id),
                eq(credentialRepos.repoId, responsibleRepoId),
              ),
            )
            .limit(1)
    const currentAuto = responsible?.autoMaterialize === true
    if (p.autoMaterialize !== currentAuto)
      throw new RpcError('InvalidParams', '自动带上已移到代码库凭证区设置')
  }
  const time = stamp()
  try {
    await orm.transaction(async (tx) => {
      const [updated] = await tx
        .update(credentials)
        .set({
          ...(nextDisplayName !== undefined ? { name: nextDisplayName } : {}),
          ...(p.description !== undefined ? { description: p.description } : {}),
          ...(p.instructions !== undefined ? { instructions: p.instructions } : {}),
          ...(sealedEnvText === undefined ? {} : { envText: sealedEnvText }),
          updatedAt: time,
        })
        .where(and(eq(credentials.id, p.id), isNull(credentials.deletedAt)))
        .returning({ id: credentials.id, repoId: credentials.repoId })
      if (!updated) objectNotFound('credential', p.id)
      const filesChanged = await applyWriteFileOps(tx, p.id, p, files, time, box)
      const before: AuditFields = {}
      const after: AuditFields = {}
      putChanged(before, after, 'name', String(current.name), nextDisplayName)
      putChanged(before, after, 'description', String(current.description ?? ''), p.description)
      if (p.instructions !== undefined && p.instructions !== String(current.instructions ?? '')) {
        before.instructions = auditText(String(current.instructions ?? ''))
        after.instructions = auditText(p.instructions)
      }
      if (sealedEnvText !== undefined) after.envTextChanged = true
      if (filesChanged) after.filesChanged = true
      if (Object.keys(before).length === 0 && Object.keys(after).length === 0) return
      await recordAudit(tx, {
        action: 'credential/update',
        targetType: 'credential',
        targetId: p.id,
        targetName: nextDisplayName ?? String(current.name),
        actor: auditActor,
        before,
        after,
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
    })
  } catch (error) {
    throw mapPostgresError(error)
  }
  return summaryById(orm, actor, p.id, box)
}

const credentialDelete: RpcHandler = async (ctx, raw) => {
  await assertHumanOrPrivileged(ctx)
  const p = parse(z.object({ id: IdSchema }), raw)
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  const auditActor = await requireAuditActor(ctx)
  const current = await activeCredential(orm, p.id)
  if (scopeOf(current) === 'task') {
    const [task] = await orm
      .select({ id: tasks.id, repoId: tasks.repoId })
      .from(tasks)
      .where(eq(tasks.id, Number(current.taskId)))
      .limit(1)
    if (!task) objectNotFound('credential', p.id)
    if (!(await canReadRepo(orm, actor, Number(task.repoId))))
      throw new RpcError('PermissionDenied', '你没有访问该凭证的权限')
    const time = stamp()
    await orm.transaction(async (tx) => {
      const [locked] = await tx.select().from(tasks).where(eq(tasks.id, task.id)).for('update')
      if (!locked) objectNotFound('task', task.id)
      await tx
        .update(tasks)
        .set({
          credentialIds: locked.credentialIds.filter((id) => Number(id) !== Number(p.id)),
          updatedAt: time,
        })
        .where(eq(tasks.id, task.id))
      await tx
        .update(credentials)
        .set({ envText: '', deletedAt: time, updatedAt: time })
        .where(and(eq(credentials.id, p.id), isNull(credentials.deletedAt)))
      await tx
        .update(credentialFiles)
        .set({ content: '', sizeBytes: 0, updatedAt: time })
        .where(eq(credentialFiles.credentialId, p.id))
      await recordAudit(tx, {
        action: 'credential/delete',
        targetType: 'credential',
        targetId: p.id,
        targetName: String(current.name),
        actor: auditActor,
        before: { name: String(current.name), taskId: Number(current.taskId) },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
    })
    return { deleted: true }
  }
  await assertCanManage(orm, actor, current)
  await assertNotFrozen(orm, actor, current)
  const time = stamp()
  const deletedName = `${String(current.name)} #${String(current.id)}`
  const deleted = await orm.transaction(async (tx) => {
    const [row] = await tx
      .update(credentials)
      .set({ name: deletedName, envText: '', deletedAt: time, updatedAt: time })
      .where(and(eq(credentials.id, p.id), isNull(credentials.deletedAt)))
      .returning({ id: credentials.id })
    if (!row) return false
    await tx
      .update(credentialFiles)
      .set({ content: '', sizeBytes: 0, updatedAt: time })
      .where(eq(credentialFiles.credentialId, p.id))
    await tx.delete(credentialRepos).where(eq(credentialRepos.credentialId, p.id))
    await recordAudit(tx, {
      action: 'credential/delete',
      targetType: 'credential',
      targetId: p.id,
      targetName: String(current.name),
      actor: auditActor,
      before: {
        name: String(current.name),
        ownerUserId: current.ownerUserId === null ? null : Number(current.ownerUserId),
        repoId: current.repoId === null ? null : Number(current.repoId),
      },
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
    })
    return true
  })
  if (!deleted) objectNotFound('credential', p.id)
  return { deleted: true }
}

const credentialSave: RpcHandler = async (ctx, raw) => {
  await assertHumanOrPrivileged(ctx)
  const p = parse(
    z.object({
      ...credentialWriteSchema,
      id: IdSchema,
      ownerRepoId: IdSchema.nullable().optional(),
      accessRepoIds: z.array(IdSchema).optional(),
      expectedUpdatedAt: z.number().int().nonnegative().optional(),
    }),
    raw,
  )
  validateEnvText(p.envText)
  const nextEnvPlain = resolveEnvTextWrite(p.envText)
  const nextDisplayName = p.name === undefined ? undefined : normalizeDisplayName(p.name)
  logIgnoredEmptyEnvText(p.id, p.envText)
  const files = fileWrites(p.files)
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  const box = ctx.deps.secretBox
  const auditActor = await requireAuditActor(ctx)
  const current = await activeCredential(orm, p.id)
  assertNotTaskScoped(current)
  const currentRepoId = current.repoId === null ? null : Number(current.repoId)
  const currentOwnerUserId = current.ownerUserId === null ? null : Number(current.ownerUserId)

  const contentChanged =
    p.name !== undefined ||
    p.description !== undefined ||
    p.instructions !== undefined ||
    nextEnvPlain !== undefined ||
    files !== undefined ||
    p.upsertFiles !== undefined ||
    p.removeFiles !== undefined
  const ownerProvided = p.ownerRepoId !== undefined
  const desiredOwnerRepoId: number | null = ownerProvided ? (p.ownerRepoId ?? null) : currentRepoId
  const ownerChanged = ownerProvided && desiredOwnerRepoId !== currentRepoId
  const accessProvided = p.accessRepoIds !== undefined

  if (ownerChanged && desiredOwnerRepoId === null && currentRepoId !== null)
    throw new RpcError('InvalidParams', '凭证不能改为个人归属')
  if (desiredOwnerRepoId === null && accessProvided && (p.accessRepoIds?.length ?? 0) > 0)
    throw new RpcError('InvalidParams', '个人凭证没有共享')

  const frozen = await frozenState(orm, current)
  if (!actor.isSuperAdmin && (contentChanged || ownerChanged || accessProvided) && frozen)
    throw new RpcError('PermissionDenied', '该凭证已冻结，只有超级管理员可以处理')

  if (contentChanged && !actor.isSuperAdmin && !(await canManageCredential(orm, actor, current)))
    throw new RpcError('PermissionDenied', '你没有管理该凭证的权限')
  if (ownerChanged) {
    if (currentRepoId === null) {
      if (!actor.isSuperAdmin && currentOwnerUserId !== actor.userId)
        throw new RpcError('PermissionDenied', '只有凭证所有者可以变更归属')
    } else if (!actor.isSuperAdmin && !(await canManageCredential(orm, actor, current))) {
      throw new RpcError('PermissionDenied', '你没有管理该凭证的权限')
    }
    if (desiredOwnerRepoId !== null && !(await canUseRepo(orm, actor, desiredOwnerRepoId)))
      throw new RpcError('PermissionDenied', '你没有管理目标代码库凭证的权限')
  }
  if (
    accessProvided &&
    desiredOwnerRepoId !== null &&
    !(await canUseRepo(orm, actor, desiredOwnerRepoId))
  )
    throw new RpcError('PermissionDenied', '你没有管理该代码库的权限')
  if (ownerProvided && desiredOwnerRepoId !== null) await assertRepo(orm, desiredOwnerRepoId)
  if (accessProvided)
    for (const repoId of p.accessRepoIds ?? []) {
      if (repoId !== desiredOwnerRepoId) await assertRepo(orm, repoId)
    }

  const time = stamp()
  try {
    await orm.transaction(async (tx) => {
      const before: AuditFields = {}
      const after: AuditFields = {}
      const updateSet: Record<string, unknown> = { updatedAt: time }
      if (nextDisplayName !== undefined) updateSet.name = nextDisplayName
      if (p.description !== undefined) updateSet.description = p.description
      if (p.instructions !== undefined) updateSet.instructions = p.instructions
      const envTextChanged =
        nextEnvPlain !== undefined &&
        box.contentChanged(SECRET_AAD.credentialsEnvText, String(current.envText), nextEnvPlain)
      if (envTextChanged) updateSet.envText = box.seal(SECRET_AAD.credentialsEnvText, nextEnvPlain)
      if (ownerChanged) {
        if (desiredOwnerRepoId === null) {
          updateSet.ownerUserId = currentOwnerUserId
          updateSet.repoId = null
        } else {
          updateSet.ownerUserId = null
          updateSet.repoId = desiredOwnerRepoId
        }
      }
      const condition =
        p.expectedUpdatedAt !== undefined
          ? and(
              eq(credentials.id, p.id),
              isNull(credentials.deletedAt),
              eq(credentials.updatedAt, p.expectedUpdatedAt),
            )
          : and(eq(credentials.id, p.id), isNull(credentials.deletedAt))
      const [updated] = await tx
        .update(credentials)
        .set(updateSet)
        .where(condition)
        .returning({ id: credentials.id })
      if (!updated) {
        if (p.expectedUpdatedAt !== undefined)
          throw new RpcError('ObjectModified', '凭证已被其他终端修改，请刷新后重试')
        objectNotFound('credential', p.id)
      }
      const filesChanged = await applyWriteFileOps(tx, p.id, p, files, time, box)

      const existingRows = await tx
        .select({ repoId: credentialRepos.repoId })
        .from(credentialRepos)
        .where(eq(credentialRepos.credentialId, p.id))
      const existing = new Set(existingRows.map((row) => Number(row.repoId)))
      let desired: Set<number>
      if (desiredOwnerRepoId === null) {
        desired = new Set()
      } else if (accessProvided) {
        desired = new Set((p.accessRepoIds ?? []).filter((id) => id !== desiredOwnerRepoId))
        desired.add(desiredOwnerRepoId)
      } else {
        desired = new Set(existing)
        desired.add(desiredOwnerRepoId)
        if (ownerChanged && currentRepoId !== null) desired.add(currentRepoId)
      }
      for (const repoId of existing) {
        if (!desired.has(repoId))
          await tx
            .delete(credentialRepos)
            .where(and(eq(credentialRepos.credentialId, p.id), eq(credentialRepos.repoId, repoId)))
      }
      for (const repoId of desired) {
        if (!existing.has(repoId))
          await tx
            .insert(credentialRepos)
            .values({
              credentialId: p.id,
              repoId,
              autoMaterialize: false,
              createdAt: time,
              updatedAt: time,
            })
            .onConflictDoNothing({ target: [credentialRepos.credentialId, credentialRepos.repoId] })
      }
      putChanged(before, after, 'name', String(current.name), nextDisplayName)
      putChanged(before, after, 'description', String(current.description ?? ''), p.description)
      if (p.instructions !== undefined && p.instructions !== String(current.instructions ?? '')) {
        before.instructions = auditText(String(current.instructions ?? ''))
        after.instructions = auditText(p.instructions)
      }
      if (envTextChanged) after.envTextChanged = true
      if (filesChanged) after.filesChanged = true
      putChanged(before, after, 'ownerRepoId', currentRepoId, desiredOwnerRepoId)
      const beforeShared = [...existing].filter((id) => id !== currentRepoId).sort((a, b) => a - b)
      const afterShared = [...desired]
        .filter((id) => id !== desiredOwnerRepoId)
        .sort((a, b) => a - b)
      if (JSON.stringify(beforeShared) !== JSON.stringify(afterShared)) {
        before.accessRepoIds = beforeShared
        after.accessRepoIds = afterShared
      }
      if (Object.keys(before).length === 0 && Object.keys(after).length === 0) return
      await recordAudit(tx, {
        action: 'credential/save',
        targetType: 'credential',
        targetId: p.id,
        targetName: nextDisplayName ?? String(current.name),
        actor: auditActor,
        before,
        after,
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
    })
  } catch (error) {
    throw mapPostgresError(error)
  }
  console.info(
    JSON.stringify({
      level: 'info',
      component: 'credential',
      kind: 'save',
      credentialId: p.id,
      fromRepoId: currentRepoId,
      toRepoId: desiredOwnerRepoId,
      actorUserId: actor.userId,
    }),
  )
  return detailResponse(orm, actor, await activeCredential(orm, p.id), box)
}

const credentialCreateTemporary: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      taskId: IdSchema,
      name: z.string().max(255),
      content: z.string(),
      contentEncoding: z.enum(['utf8', 'base64']),
    }),
    raw,
  )
  if (ctx.agentPrincipal && p.taskId !== ctx.agentPrincipal.taskId)
    throw new RpcError('PermissionDenied', '只能为当前任务创建临时凭证')
  const sizeBytes = validateFileContent(p.content, p.contentEncoding)
  if (sizeBytes === 0) throw new RpcError('InvalidParams', '凭证文件不能为空')
  const displayName = normalizeDisplayName(p.name)
  const fileName = normalizeFileName(p.name)
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  const box = ctx.deps.secretBox
  const auditActor = await requireAuditActor(ctx)
  const creatorUserId = await actorUserId(ctx, orm)
  const time = stamp()
  let credentialId: number
  try {
    credentialId = await orm.transaction(async (tx) => {
      const [task] = await tx
        .select({
          id: tasks.id,
          status: tasks.status,
          repoId: tasks.repoId,
          credentialIds: tasks.credentialIds,
        })
        .from(tasks)
        .where(eq(tasks.id, p.taskId))
        .for('update')
      if (!task) objectNotFound('task', p.taskId)
      if (task.status !== 'open') throw new RpcError('ObjectInUse', '临时凭证需要打开的任务')
      if (!(await canReadRepo(tx, actor, Number(task.repoId))))
        throw new RpcError('PermissionDenied', '你没有访问该任务所属代码库的权限')
      const [created] = await tx
        .insert(credentials)
        .values({
          name: displayName,
          description: '',
          instructions: TEMPORARY_CREDENTIAL_INSTRUCTIONS,
          envText: box.seal(SECRET_AAD.credentialsEnvText, ''),
          ownerUserId: null,
          repoId: null,
          taskId: p.taskId,
          createdByUserId: creatorUserId,
          createdAt: time,
          updatedAt: time,
        })
        .returning({ id: credentials.id })
      if (!created) throw new Error('Credential insert returned no row')
      await tx.insert(credentialFiles).values({
        credentialId: created.id,
        name: fileName,
        content: box.seal(SECRET_AAD.credentialFilesContent, p.content),
        contentEncoding: p.contentEncoding,
        sizeBytes,
        createdAt: time,
        updatedAt: time,
      })
      await tx
        .update(tasks)
        .set({
          credentialIds: mergeCredentialIds(task.credentialIds, [created.id]),
          updatedAt: time,
        })
        .where(eq(tasks.id, p.taskId))
      await recordAudit(tx, {
        action: 'credential/createTemporary',
        targetType: 'credential',
        targetId: created.id,
        targetName: displayName,
        actor: auditActor,
        after: { name: displayName, taskId: p.taskId, sizeBytes },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      return created.id
    })
  } catch (error) {
    throw mapPostgresError(error)
  }
  return { credentialId, name: displayName, sizeBytes, createdAt: time }
}

export function registerCredentialRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'credential/create': credentialCreate,
    'credential/createTemporary': credentialCreateTemporary,
    'credential/list': credentialList,
    'credential/get': credentialGet,
    'credential/reveal': credentialReveal,
    'credential/update': credentialUpdate,
    'credential/save': credentialSave,
    'credential/delete': credentialDelete,
    'credential/copy': credentialCopyDeprecated,
  }))
    register(method, handler)
}

const credentialCopyDeprecated: RpcHandler = async () => {
  throw new RpcError('InvalidParams', '凭证复制已下线；请改用共享或新建')
}

export { credentialCopyDeprecated }
