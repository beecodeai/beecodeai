import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { IdSchema, NameSchema } from './business-shared.js'
import { isEnvTextLine } from './credential-catalog.js'
import { normalizeFileName } from './credential-file-name.js'
import type { ServerOrm } from './db/database.js'
import { credentialFiles } from './db/schema.js'
import { RpcError } from './rpc.js'
import type { SecretBox } from './secret-box.js'
import { SECRET_AAD } from './secret-fields.js'

const MAX_FILES = 32
const MAX_FILE_BYTES = 100 * 1024
const MAX_ENV_TEXT_BYTES = 100 * 1024

type FileWrite = {
  name: string
  content: string
  contentEncoding: 'utf8' | 'base64'
  sizeBytes: number
}
type Transaction = Parameters<Parameters<ServerOrm['transaction']>[0]>[0]

export const credentialFilesSchema = z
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

/**
 * 编辑（save/update）：envText 只表达「改 / 不改」。
 * 省略=不改；null=清空；非空=覆盖；''=报错（如需清空请传 null）。
 */
export const credentialWriteSchema = {
  name: NameSchema.optional(),
  description: z.string().optional(),
  instructions: z.string().optional(),
  envText: z.string().nullable().optional(),
  files: credentialFilesSchema,
  upsertFiles: upsertFilesSchema,
  removeFiles: removeFilesSchema,
}

export function validateEnvText(envText: string | null | undefined) {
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
export function resolveEnvTextWrite(envText: string | null | undefined): string | undefined {
  if (envText === undefined) return undefined
  if (envText === '')
    throw new RpcError('InvalidParams', 'envText 不能为空字符串；如需清空请传 null')
  if (envText === null) return ''
  return envText
}

/** 内容校验（base64 严格校验 + 100 KiB 上限）；返回解码后字节数。createTemporary 与 fileWrites 共用。 */
export function validateFileContent(content: string, contentEncoding: 'utf8' | 'base64'): number {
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

export function fileWrites(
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

export async function replaceFiles(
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
export async function applyWriteFileOps(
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
