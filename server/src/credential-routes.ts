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
  numberArray,
  objectNotFound,
  parse,
  type Register,
  sql,
  stamp,
} from './business-shared.js'
import { isEnvTextLine } from './credential-catalog.js'
import { normalizeDisplayName, normalizeFileName } from './credential-file-name.js'
import type { ServerOrm } from './db/database.js'
import {
  agents,
  auditEvents,
  computers,
  credentialFiles,
  credentials,
  sessions,
  tasks,
  teams,
  users,
} from './db/schema.js'
import { mapPostgresError } from './postgres-errors.js'
import type { RepoReadActor } from './repo-visibility.js'
import { canReadTeam, resolveRepoReadActor, visibleTeamIds } from './repo-visibility.js'
import {
  assertHumanOrPrivileged,
  assertHumanOrPrivilegedOrDeclared,
  assertTaskAccess,
} from './resource-access.js'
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
 * 省略=不改；null=清空；非空=覆盖；''=报错（如需清空请传 null）。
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
  if (typeof envText !== 'string') return
  if (Buffer.byteLength(envText, 'utf8') > MAX_ENV_TEXT_BYTES)
    throw new RpcError('InvalidParams', 'envText 超过 100 KiB')
  if (envText.split('\n').some((line) => !isEnvTextLine(line)))
    throw new RpcError(
      'InvalidParams',
      'envText 必须是 .env 文本（每行 KEY=VALUE、# 注释或空行）；文件型内容请使用文件字段',
    )
}

/** 归一化 envText 写入意图；返回 undefined 表示本次不写 envText。 */
function resolveEnvTextWrite(envText: string | null | undefined): string | undefined {
  if (envText === undefined) return undefined
  if (envText === '')
    throw new RpcError('InvalidParams', 'envText 不能为空字符串；如需清空请传 null')
  if (envText === null) return ''
  return envText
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

function scopeOf(credential: CredentialRow): 'personal' | 'team' | 'task' {
  if (credential.taskId !== null && credential.taskId !== undefined) return 'task'
  return credential.teamId === null || credential.teamId === undefined ? 'personal' : 'team'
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
  if (scopeOf(credential) === 'personal') return Number(credential.ownerUserId) === actor.userId
  // 团队凭证是团队资源：团队成员即可管理（与旧版库成员 canUseRepo 一致）。
  return canReadTeam(orm, actor, Number(credential.teamId))
}

async function assertCanManage(
  orm: ServerOrm,
  actor: RepoReadActor,
  credential: CredentialRow,
): Promise<void> {
  if (!(await canManageCredential(orm, actor, credential)))
    throw new RpcError('PermissionDenied', '你没有管理该凭证的权限')
}

/** owner 失效（个人被禁用/删除，或团队被删）→ 冻结：非超管不可管理、不可用。 */
async function assertNotFrozen(
  orm: ServerOrm,
  actor: RepoReadActor,
  credential: CredentialRow,
): Promise<void> {
  if (!actor.isSuperAdmin && (await frozenState(orm, credential)))
    throw new RpcError('PermissionDenied', '该凭证已冻结，只有超级管理员可以处理')
}

async function frozenState(orm: ServerOrm, credential: CredentialRow): Promise<boolean> {
  if (scopeOf(credential) === 'task') return false
  if (scopeOf(credential) === 'personal') {
    if (credential.ownerUserId === null) return true
    const [owner] = await orm
      .select({ status: users.status })
      .from(users)
      .where(eq(users.id, Number(credential.ownerUserId)))
      .limit(1)
    return owner === undefined || owner.status !== 'active'
  }
  const [team] = await orm
    .select({ deletedAt: teams.deletedAt })
    .from(teams)
    .where(eq(teams.id, Number(credential.teamId)))
    .limit(1)
  return team === undefined || team.deletedAt !== null
}

type OwnerMaps = {
  usersById: Map<number, { name: string; status: string }>
  teamsById: Map<number, { name: string; ownerUserId: number; deletedAt: number | null }>
  tasksById: Map<number, string>
  visibleTeams: Set<number>
}

async function ownerMaps(
  orm: ServerOrm,
  actor: RepoReadActor,
  rows: CredentialRow[],
): Promise<OwnerMaps> {
  const userIds = [
    ...new Set(
      rows
        .map((row) => row.ownerUserId)
        .filter((v): v is number => v !== null && v !== undefined)
        .map((v) => Number(v)),
    ),
  ]
  const teamIds = [
    ...new Set(
      rows
        .map((row) => row.teamId)
        .filter((v): v is number => v !== null && v !== undefined)
        .map((v) => Number(v)),
    ),
  ]
  const taskIds = [
    ...new Set(
      rows
        .map((row) => row.taskId)
        .filter((v): v is number => v !== null && v !== undefined)
        .map((v) => Number(v)),
    ),
  ]
  const [userRows, teamRows, taskRows, visibleTeams] = await Promise.all([
    userIds.length
      ? orm
          .select({ id: users.id, displayName: users.displayName, status: users.status })
          .from(users)
          .where(inArray(users.id, userIds))
      : Promise.resolve([]),
    teamIds.length
      ? orm
          .select({
            id: teams.id,
            name: teams.name,
            ownerUserId: teams.ownerUserId,
            deletedAt: teams.deletedAt,
          })
          .from(teams)
          .where(inArray(teams.id, teamIds))
      : Promise.resolve([]),
    taskIds.length
      ? orm
          .select({ id: tasks.id, title: tasks.title })
          .from(tasks)
          .where(inArray(tasks.id, taskIds))
      : Promise.resolve([]),
    visibleTeamIds(orm, actor),
  ])
  return {
    usersById: new Map(
      userRows.map((row) => [Number(row.id), { name: row.displayName, status: row.status }]),
    ),
    teamsById: new Map(
      teamRows.map((row) => [
        Number(row.id),
        {
          name: row.name,
          ownerUserId: Number(row.ownerUserId),
          deletedAt: row.deletedAt === null ? null : Number(row.deletedAt),
        },
      ]),
    ),
    tasksById: new Map(taskRows.map((row) => [Number(row.id), String(row.title)])),
    visibleTeams,
  }
}

function credentialSummary(
  row: CredentialRow,
  maps: OwnerMaps,
  actor: RepoReadActor,
  taskCount: number,
  files: Array<Record<string, unknown>>,
  box: SecretBox,
) {
  const ownerUserId = row.ownerUserId === null ? null : Number(row.ownerUserId)
  const teamId = row.teamId === null || row.teamId === undefined ? null : Number(row.teamId)
  const ownerTaskId = row.taskId === null || row.taskId === undefined ? null : Number(row.taskId)
  const ownerUser = ownerUserId === null ? undefined : maps.usersById.get(ownerUserId)
  const team = teamId === null ? undefined : maps.teamsById.get(teamId)
  const deleted = row.deletedAt !== null && row.deletedAt !== undefined
  const frozen =
    ownerTaskId !== null
      ? false
      : teamId === null
        ? ownerUser === undefined || ownerUser.status !== 'active'
        : team === undefined || team.deletedAt !== null
  const teamVisible = teamId !== null && maps.visibleTeams.has(teamId)
  const canManage =
    ownerTaskId !== null
      ? false
      : actor.isSuperAdmin
        ? true
        : frozen
          ? false
          : teamId === null
            ? ownerUserId === actor.userId
            : teamVisible &&
              (team?.ownerUserId === actor.userId || Number(row.createdByUserId) === actor.userId)
  const canReveal =
    ownerTaskId !== null
      ? true
      : actor.isSuperAdmin
        ? true
        : teamId === null
          ? ownerUserId === actor.userId
          : teamVisible
  return {
    id: Number(row.id),
    name: String(row.name),
    description: String(row.description),
    instructions: String(row.instructions),
    envConfigured: box.open(SECRET_AAD.credentialsEnvText, String(row.envText)).length > 0,
    teamId,
    teamName: team?.name ?? null,
    ownerUserId,
    ownerName: ownerUser?.name ?? null,
    scope: ownerTaskId !== null ? 'task' : teamId === null ? 'personal' : 'team',
    taskId: ownerTaskId,
    taskTitle: ownerTaskId === null ? null : (maps.tasksById.get(ownerTaskId) ?? null),
    autoMaterialize: row.autoMaterialize === true,
    taskCount,
    canManage,
    canReveal,
    canDelete: ownerTaskId !== null ? true : canManage,
    frozen,
    deleted,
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
  const [fileRows, openTaskRows] = await Promise.all([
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
    orm.select({ credentialIds: tasks.credentialIds }).from(tasks).where(eq(tasks.status, 'open')),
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
  const counts = new Map<number, number>()
  for (const task of openTaskRows) {
    for (const id of new Set(numberArray(task.credentialIds))) {
      counts.set(id, (counts.get(id) ?? 0) + 1)
    }
  }
  return rows.map((row) =>
    credentialSummary(
      row,
      maps,
      actor,
      counts.get(Number(row.id)) ?? 0,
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

/** credential/get / credential/reveal / list 共用的凭证明细（无 envText / 文件正文；明文只在 reveal）。 */
async function detailResponse(
  orm: ServerOrm,
  actor: RepoReadActor,
  row: CredentialRow,
  box: SecretBox,
) {
  const [summary] = await summariesFor(orm, actor, [row], box)
  return summary
}

/** credential/get / credential/reveal 共用的读取权限与冻结判定。 */
async function assertCanReadCredential(orm: ServerOrm, actor: RepoReadActor, row: CredentialRow) {
  const id = Number(row.id)
  if (row.deletedAt !== null && row.deletedAt !== undefined && !actor.isSuperAdmin)
    objectNotFound('credential', id)
  if (actor.isSuperAdmin) return
  const scope = scopeOf(row)
  if (scope === 'task') {
    await assertTaskAccess(orm, actor, Number(row.taskId))
    return
  }
  if (scope === 'personal') {
    if (Number(row.ownerUserId) !== actor.userId)
      throw new RpcError('PermissionDenied', '你没有访问该凭证的权限')
    return
  }
  if (!(await canReadTeam(orm, actor, Number(row.teamId))))
    throw new RpcError('PermissionDenied', '你没有访问该凭证的权限')
  if (await frozenState(orm, row)) throw new RpcError('PermissionDenied', '该凭证已冻结')
}

const credentialGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  await assertHumanOrPrivilegedOrDeclared(ctx, p.id)
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  const row = await getRow(orm, 'credentials', p.id)
  if (!row) objectNotFound('credential', p.id)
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
  const row = await getRow(orm, 'credentials', p.id)
  if (!row) objectNotFound('credential', p.id)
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

const credentialList: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ repoId: z.never().optional() }).optional(), raw)
  void p
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  const rows = actor.isSuperAdmin
    ? await orm.select().from(credentials).orderBy(asc(credentials.name), asc(credentials.id))
    : await (async () => {
        const teamIds = [...(await visibleTeamIds(orm, actor))]
        const taskRows = teamIds.length
          ? await orm.select({ id: tasks.id }).from(tasks).where(inArray(tasks.teamId, teamIds))
          : []
        const taskIds = taskRows.map((row) => Number(row.id))
        const conditions = [isNull(credentials.deletedAt)]
        const scope = or(
          eq(credentials.ownerUserId, actor.userId),
          teamIds.length ? inArray(credentials.teamId, teamIds) : undefined,
          taskIds.length
            ? and(
                isNotNull(credentials.taskId),
                eq(credentials.createdByUserId, actor.userId),
                inArray(credentials.taskId, taskIds),
              )
            : undefined,
        )
        if (scope) conditions.push(scope)
        return orm
          .select()
          .from(credentials)
          .where(and(...conditions))
          .orderBy(asc(credentials.name), asc(credentials.id))
      })()
  const items = await summariesFor(orm, actor, rows, ctx.deps.secretBox)
  return { items }
}

const credentialCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      scope: z.enum(['personal', 'team', 'task']),
      teamId: IdSchema.optional(),
      taskId: IdSchema.optional(),
      name: NameSchema,
      description: z.string().optional(),
      instructions: z.string().optional(),
      envText: z.string().optional(),
      files: credentialFilesSchema,
    }),
    raw,
  )
  validateEnvText(p.envText)
  const scope = p.scope
  if (scope === 'personal') {
    if (!ctx.humanPrincipal) throw new RpcError('InvalidParams', 'Agent 不能创建个人凭证')
    if (p.teamId !== undefined || p.taskId !== undefined)
      throw new RpcError('InvalidParams', '个人凭证不能同时指定 teamId/taskId')
  } else if (scope === 'team') {
    if (p.teamId === undefined) throw new RpcError('InvalidParams', 'team 归属必须指定 teamId')
    if (p.taskId !== undefined) throw new RpcError('InvalidParams', 'team 归属不能指定 taskId')
  } else {
    if (p.taskId === undefined) throw new RpcError('InvalidParams', 'task 归属必须指定 taskId')
    if (p.teamId !== undefined) throw new RpcError('InvalidParams', 'task 归属不能指定 teamId')
    if (ctx.agentPrincipal && p.taskId !== ctx.agentPrincipal.taskId)
      throw new RpcError('PermissionDenied', '只能为当前任务创建临时凭证')
  }
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  const box = ctx.deps.secretBox
  const auditActor = await requireAuditActor(ctx)
  const creatorUserId = await actorUserId(ctx, orm)
  const displayName = normalizeDisplayName(String(p.name ?? ''))
  const time = stamp()
  let credentialId: number
  try {
    credentialId = await orm.transaction(async (tx) => {
      let task: typeof tasks.$inferSelect | undefined
      if (scope === 'team') {
        if (!(await canReadTeam(tx, actor, p.teamId!)))
          throw new RpcError('PermissionDenied', '你没有该团队的权限')
        // Agent 显式建团队凭证：创建即并入当前任务；人类不自动并入。
        if (ctx.agentPrincipal) {
          task = await assertTaskAccess(tx, actor, ctx.agentPrincipal.taskId)
          if (task.status !== 'open')
            throw new RpcError('InvalidParams', '任务已关闭，不能创建并授权凭证')
        }
      }
      if (scope === 'task') {
        task = await assertTaskAccess(tx, actor, p.taskId!)
        if (task.status !== 'open')
          throw new RpcError('InvalidParams', '任务已关闭，不能创建临时凭证')
      }
      const [created] = await tx
        .insert(credentials)
        .values({
          name: displayName,
          description: p.description ?? '',
          instructions: p.instructions ?? '',
          envText: box.seal(SECRET_AAD.credentialsEnvText, p.envText ?? ''),
          ownerUserId: scope === 'personal' ? creatorUserId : null,
          teamId: scope === 'team' ? p.teamId! : null,
          taskId: scope === 'task' ? p.taskId! : null,
          autoMaterialize: false,
          createdByUserId: creatorUserId,
          createdAt: time,
          updatedAt: time,
        })
        .returning({ id: credentials.id })
      if (!created) throw new Error('Credential insert returned no row')
      const writes = fileWrites(p.files)
      if (writes !== undefined) await replaceFiles(tx, created.id, writes, time, box)
      if (task) {
        const [locked] = await tx.select().from(tasks).where(eq(tasks.id, task.id)).for('update')
        if (!locked) objectNotFound('task', task.id)
        await tx
          .update(tasks)
          .set({
            credentialIds: mergeCredentialIds(locked.credentialIds, [created.id]),
            updatedAt: time,
          })
          .where(eq(tasks.id, task.id))
      }
      await recordAudit(tx, {
        action: 'credential/create',
        targetType: 'credential',
        targetId: created.id,
        targetName: displayName,
        actor: auditActor,
        after: {
          name: displayName,
          scope,
          teamId: scope === 'team' ? p.teamId! : null,
          taskId: scope === 'task' ? p.taskId! : null,
          ...(task ? { authorizedTaskId: task.id } : {}),
        },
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

const credentialUpdate: RpcHandler = async (ctx, raw) => {
  await assertHumanOrPrivileged(ctx)
  const p = parse(
    z.object({
      id: IdSchema,
      ...credentialWriteSchema,
      teamId: IdSchema.optional(),
      autoMaterialize: z.boolean().optional(),
      expectedUpdatedAt: z.number().int().nonnegative().optional(),
    }),
    raw,
  )
  validateEnvText(p.envText)
  const nextEnvPlain = resolveEnvTextWrite(p.envText)
  const nextDisplayName = p.name === undefined ? undefined : normalizeDisplayName(p.name)
  if (
    p.name === undefined &&
    p.description === undefined &&
    p.instructions === undefined &&
    nextEnvPlain === undefined &&
    p.files === undefined &&
    p.upsertFiles === undefined &&
    p.removeFiles === undefined &&
    p.teamId === undefined &&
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
  if (p.autoMaterialize !== undefined && scopeOf(current) !== 'team')
    throw new RpcError('InvalidParams', '只有团队凭证可以切换自动带上')
  const currentTeamId =
    current.teamId === null || current.teamId === undefined ? null : Number(current.teamId)
  const changesTeam = p.teamId !== undefined && p.teamId !== currentTeamId
  if (changesTeam) {
    // 归属只允许个人 → 团队、团队 → 团队；与旧版一致，不支持团队 → 个人。
    if (!(await canReadTeam(orm, actor, p.teamId!)))
      throw new RpcError('PermissionDenied', '你没有目标团队的权限')
  }
  const sealedEnvText =
    nextEnvPlain !== undefined &&
    box.contentChanged(SECRET_AAD.credentialsEnvText, String(current.envText), nextEnvPlain)
      ? box.seal(SECRET_AAD.credentialsEnvText, nextEnvPlain)
      : undefined
  const time = stamp()
  try {
    await orm.transaction(async (tx) => {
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
        .set({
          ...(nextDisplayName !== undefined ? { name: nextDisplayName } : {}),
          ...(p.description !== undefined ? { description: p.description } : {}),
          ...(p.instructions !== undefined ? { instructions: p.instructions } : {}),
          ...(sealedEnvText === undefined ? {} : { envText: sealedEnvText }),
          ...(changesTeam
            ? { teamId: p.teamId, ownerUserId: null, autoMaterialize: false }
            : p.autoMaterialize === undefined
              ? {}
              : { autoMaterialize: p.autoMaterialize }),
          updatedAt: time,
        })
        .where(condition)
        .returning({ id: credentials.id })
      if (!updated) {
        if (p.expectedUpdatedAt !== undefined)
          throw new RpcError('ObjectModified', '凭证已被其他终端修改，请刷新后重试')
        objectNotFound('credential', p.id)
      }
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
      if (changesTeam) {
        before.teamId = currentTeamId
        after.teamId = p.teamId ?? null
        if (current.autoMaterialize === true) {
          before.autoMaterialize = true
          after.autoMaterialize = false
        }
      } else {
        putChanged(
          before,
          after,
          'autoMaterialize',
          current.autoMaterialize === true,
          p.autoMaterialize,
        )
      }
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
  const p = parse(z.object({ id: IdSchema, purgeDeleted: z.boolean().optional() }), raw)
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  const auditActor = await requireAuditActor(ctx)
  const current = await getRow(orm, 'credentials', p.id)
  if (!current) objectNotFound('credential', p.id)

  if (p.purgeDeleted === true) {
    if (!actor.isSuperAdmin) throw new RpcError('PermissionDenied', '只有超级管理员可以彻底删除')
    if (current.deletedAt === null || current.deletedAt === undefined)
      throw new RpcError('InvalidParams', '只能彻底删除已删除的凭证')
    const removed = await orm.transaction(async (tx) => {
      const allTasks = await tx
        .select({ id: tasks.id, credentialIds: tasks.credentialIds })
        .from(tasks)
      const rows = allTasks.filter((task) => numberArray(task.credentialIds).includes(p.id))
      const time = stamp()
      for (const task of rows) {
        await tx
          .update(tasks)
          .set({
            credentialIds: numberArray(task.credentialIds).filter((id) => Number(id) !== p.id),
            updatedAt: time,
          })
          .where(eq(tasks.id, task.id))
      }
      await tx.delete(credentialFiles).where(eq(credentialFiles.credentialId, p.id))
      await tx.delete(credentials).where(eq(credentials.id, p.id))
      await recordAudit(tx, {
        action: 'credential/delete',
        targetType: 'credential',
        targetId: p.id,
        targetName: String(current.name),
        actor: auditActor,
        after: { purgeDeleted: true, removedFromTasks: rows.length },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      return rows.length
    })
    return { deleted: true, removedFromTasks: removed }
  }

  const scope = scopeOf(current)
  if (scope === 'task') {
    const task = await assertTaskAccess(orm, actor, Number(current.taskId))
    const time = stamp()
    await orm.transaction(async (tx) => {
      const [locked] = await tx.select().from(tasks).where(eq(tasks.id, task.id)).for('update')
      if (!locked) objectNotFound('task', task.id)
      await tx
        .update(tasks)
        .set({
          credentialIds: locked.credentialIds.filter((id) => Number(id) !== p.id),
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
    const computers = [
      ...new Set(
        (
          await orm
            .select({ computerId: sessions.computerId })
            .from(sessions)
            .where(eq(sessions.taskId, Number(current.taskId)))
        ).map((row) => Number(row.computerId)),
      ),
    ]
    for (const computerId of computers) {
      void ctx.deps.daemonClient
        .credentialCleanup(computerId, Number(current.taskId), p.id, ctx.requestId)
        .catch((error) => {
          console.error('[credential/delete] daemon cleanup failed', {
            computerId,
            credentialId: p.id,
            error: String(error),
          })
        })
    }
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
    await recordAudit(tx, {
      action: 'credential/delete',
      targetType: 'credential',
      targetId: p.id,
      targetName: String(current.name),
      actor: auditActor,
      before: {
        name: String(current.name),
        ownerUserId: current.ownerUserId === null ? null : Number(current.ownerUserId),
        teamId: current.teamId === null ? null : Number(current.teamId),
      },
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
    })
    return true
  })
  if (!deleted) objectNotFound('credential', p.id)
  return { deleted: true }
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
      const task = await assertTaskAccess(tx, actor, p.taskId)
      if (task.status !== 'open') throw new RpcError('ObjectInUse', '临时凭证需要打开的任务')
      const [created] = await tx
        .insert(credentials)
        .values({
          name: displayName,
          description: '',
          instructions: TEMPORARY_CREDENTIAL_INSTRUCTIONS,
          envText: box.seal(SECRET_AAD.credentialsEnvText, ''),
          ownerUserId: null,
          teamId: null,
          taskId: p.taskId,
          autoMaterialize: false,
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
      const [locked] = await tx.select().from(tasks).where(eq(tasks.id, p.taskId)).for('update')
      if (!locked) objectNotFound('task', p.taskId)
      await tx
        .update(tasks)
        .set({
          credentialIds: mergeCredentialIds(locked.credentialIds, [created.id]),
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

const credentialUsage: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      credentialId: IdSchema.optional(),
      taskId: IdSchema.optional(),
      limit: z.number().int().positive().max(100).optional(),
    }),
    raw,
  )
  if ((p.credentialId === undefined) === (p.taskId === undefined))
    throw new RpcError('InvalidParams', 'credentialId 与 taskId 必须且只能传一个')
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  const limit = p.limit ?? 20
  if (p.credentialId !== undefined) {
    const row = await getRow(orm, 'credentials', p.credentialId)
    if (!row) objectNotFound('credential', p.credentialId)
    await assertCanReadCredential(orm, actor, row)
  } else {
    await assertTaskAccess(orm, actor, p.taskId!)
  }
  const rows = await orm
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.action, 'daemon/credential/materialize'),
        p.credentialId !== undefined
          ? eq(auditEvents.targetId, String(p.credentialId))
          : eq(auditEvents.actorTaskId, p.taskId!),
      ),
    )
    .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
    .limit(limit)
  const taskIds = [...new Set(rows.map((row) => Number(row.actorTaskId)).filter((id) => id > 0))]
  const agentIds = [...new Set(rows.map((row) => Number(row.actorAgentId)).filter((id) => id > 0))]
  const [taskRows, agentRows] = await Promise.all([
    taskIds.length
      ? orm
          .select({ id: tasks.id, title: tasks.title })
          .from(tasks)
          .where(inArray(tasks.id, taskIds))
      : Promise.resolve([]),
    agentIds.length
      ? orm
          .select({ id: agents.id, name: agents.name, computerId: agents.computerId })
          .from(agents)
          .where(inArray(agents.id, agentIds))
      : Promise.resolve([]),
  ])
  const taskTitleById = new Map(taskRows.map((row) => [Number(row.id), String(row.title)]))
  const agentById = new Map(agentRows.map((row) => [Number(row.id), row]))
  const computerIds = [
    ...new Set(agentRows.map((row) => Number(row.computerId)).filter((id) => Number.isInteger(id))),
  ]
  const computerRows = computerIds.length
    ? await orm
        .select({ id: computers.id, name: computers.name })
        .from(computers)
        .where(inArray(computers.id, computerIds))
    : []
  const computerNameById = new Map(computerRows.map((row) => [Number(row.id), String(row.name)]))
  return {
    items: rows.map((row) => {
      const after = (row.after ?? {}) as Record<string, unknown>
      const agentId = row.actorAgentId === null ? null : Number(row.actorAgentId)
      const agent = agentId === null ? undefined : agentById.get(agentId)
      const computerId =
        after.computerId === undefined || after.computerId === null
          ? agent === undefined
            ? null
            : Number(agent.computerId)
          : Number(after.computerId)
      return {
        id: Number(row.id),
        createdAt: Number(row.createdAt),
        credentialId: Number(row.targetId),
        credentialName: row.targetName === null ? null : String(row.targetName),
        outcome: String(row.outcome),
        errorCode: row.errorCode === null ? null : String(row.errorCode),
        errorMessage: row.errorMessage === null ? null : String(row.errorMessage),
        taskId: row.actorTaskId === null ? null : Number(row.actorTaskId),
        taskTitle:
          row.actorTaskId === null ? null : (taskTitleById.get(Number(row.actorTaskId)) ?? null),
        agentId,
        agentName: agent === undefined ? null : String(agent.name),
        computerId: Number.isInteger(computerId) ? computerId : null,
        computerName:
          Number.isInteger(computerId) && computerId !== null
            ? (computerNameById.get(computerId) ?? null)
            : null,
      }
    }),
  }
}

export function registerCredentialRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'credential/create': credentialCreate,
    'credential/createTemporary': credentialCreateTemporary,
    'credential/list': credentialList,
    'credential/get': credentialGet,
    'credential/reveal': credentialReveal,
    'credential/update': credentialUpdate,
    'credential/delete': credentialDelete,
    'credential/usage': credentialUsage,
  }))
    register(method, handler)
}
