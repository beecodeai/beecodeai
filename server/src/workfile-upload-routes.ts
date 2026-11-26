/**
 * 大文件上传（任务 45208）：start / chunk / cancel。
 *
 * 合同（提案终稿 §6.2）：
 * - start：鉴权 + 任务可读 + open + 有执行者 + 电脑在线 → Server 生成候选名 →
 *   接入器 wx 创建空文件并返回真实路径 → 复核执行者未变 → 插 workfile 行 → 返回 ref；
 * - chunk：只按行里的 canonicalPath 转发，不再解析执行者；8 MiB 原始字节，Buffer 转发；
 * - cancel：调接入器删文件（best effort）后删行，幂等。
 *
 * 不新增表/列；workfile 行就是这次上传的记录。
 */
import { and, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { assertTaskAttachmentReadable } from './attachment-access.js'
import { parse, type Register, stamp } from './business-shared.js'
import { createDiskTag, normalizeDiskName } from './credential-file-name.js'
import { DaemonClientError } from './daemon-client.js'
import { daemonRpcError } from './daemon-error-mapping.js'
import { agents, computers, tasks, workfiles } from './db/schema.js'
import { assertActorNotReadOnly } from './read-only.js'
import { requireRepoReadActor } from './repo-visibility.js'
import { type HandlerCtx, RpcError, type RpcHandler } from './rpc.js'
import {
  createWorkfileRef,
  parseWorkfileRef,
  workfileExtension,
  workfileLocationMatches,
} from './workfile-ref.js'

/** 与客户端 8 MiB 分片、Server 10 MiB 请求体上限保持一致。 */
export const WORKFILE_UPLOAD_CHUNK_MAX_BYTES = 8 * 1024 * 1024

const IdSchema = z.number().int().positive().safe()

/** 展示名：basename、去控制符/格式符、≤255 字节；中文、空格、多个点保留。 */
export function workfileDisplayName(raw: string): string {
  const base = raw.split(/[/\\]/).pop() ?? raw
  const cleaned = [...base]
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0
      return code > 0x1f && code !== 0x7f
    })
    .join('')
    .replace(/\p{Cf}/gu, '')
  let name = ''
  for (const character of cleaned) {
    if (Buffer.byteLength(name + character, 'utf8') > 255) break
    name += character
  }
  return name || 'file'
}

function mapDaemonUploadError(error: unknown): never {
  if (!(error instanceof DaemonClientError)) throw error
  const rpcError = daemonRpcError(error)
  if (rpcError) throw rpcError
  if (error.code === 'ComputerOffline')
    throw new RpcError('ComputerOffline', '电脑离线，等电脑上线后再上传')
  if (error.code === 'DaemonTimeout')
    throw new RpcError('DaemonTimeout', '电脑响应超时，请重试上传')
  throw new RpcError('InvalidDaemonResponse', '接入器返回了无效的响应')
}

interface UploadTarget {
  agentId: number
  computerId: number
}

/** 解析上传目标：任务 open、有执行者、执行者电脑已注册且在线。 */
async function resolveUploadTarget(ctx: HandlerCtx, taskId: number): Promise<UploadTarget> {
  const db = ctx.deps.db.orm
  const [task] = await db
    .select({ status: tasks.status, executorAgentId: tasks.executorAgentId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1)
  if (!task) throw new RpcError('ObjectNotFound', '任务不存在')
  if (task.status !== 'open') throw new RpcError('TaskClosed', '任务已关闭，不能再上传')
  const agentId = task.executorAgentId === null ? null : Number(task.executorAgentId)
  if (agentId === null)
    throw new RpcError('WorkfileTargetMissing', '任务还没有执行者，先分配执行者')
  const [agent] = await db
    .select({ computerId: agents.computerId })
    .from(agents)
    .where(and(eq(agents.id, agentId), isNull(agents.deletedAt)))
    .limit(1)
  if (!agent) throw new RpcError('WorkfileTargetMissing', '执行者不可用，请重新分配执行者')
  const computerId = Number(agent.computerId)
  const [computer] = await db
    .select({ tokenHash: computers.tokenHash })
    .from(computers)
    .where(and(eq(computers.id, computerId), isNull(computers.deletedAt)))
    .limit(1)
  if (!computer || computer.tokenHash === null)
    throw new RpcError('ComputerOffline', '电脑离线，等电脑上线后再上传')
  return { agentId, computerId }
}

async function cancelDaemonFile(
  ctx: HandlerCtx,
  computerId: number,
  taskId: number,
  canonicalPath: string,
): Promise<void> {
  try {
    await ctx.deps.daemonClient.transient(
      computerId,
      'workfile/upload/cancel',
      { taskId, canonicalPath },
      z.object({ deleted: z.literal(true) }),
      ctx.requestId,
    )
  } catch (error) {
    // 接入器离线/删除失败都只记日志：行仍然要删，文件随任务目录回收。
    console.error(
      `[workfile-upload] cancel file failed computerId=${computerId} taskId=${taskId} error=${(error as Error)?.name ?? 'unknown'}`,
    )
  }
}

const workfileUploadStart: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({
      taskId: IdSchema,
      filename: z.string().min(1),
      totalBytes: z.number().int().positive().safe(),
    }),
    raw,
  )
  assertActorNotReadOnly(ctx, 'workfile/upload/start')
  const actor = await requireRepoReadActor(ctx)
  const db = ctx.deps.db.orm
  await assertTaskAttachmentReadable(db, input.taskId, actor)
  const target = await resolveUploadTarget(ctx, input.taskId)

  const filename = workfileDisplayName(input.filename)
  let created: { canonicalPath: string } | undefined
  let lastConflict: unknown
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      created = await ctx.deps.daemonClient.transient(
        target.computerId,
        'workfile/upload/start',
        {
          taskId: input.taskId,
          candidateName: normalizeDiskName(filename, createDiskTag()),
          totalBytes: input.totalBytes,
        },
        z.object({ canonicalPath: z.string().min(1) }),
        ctx.requestId,
        undefined,
        30_000,
      )
      break
    } catch (error) {
      if (error instanceof DaemonClientError && error.code === 'DaemonRpcError') {
        const rpcError = daemonRpcError(error)
        if (rpcError?.code === 'UploadNameConflict') {
          lastConflict = rpcError
          continue
        }
      }
      mapDaemonUploadError(error)
    }
  }
  if (!created) throw lastConflict ?? new RpcError('InternalError', '无法创建任务文件')

  // 建文件期间执行者/任务状态可能已变：变了就撤掉文件，不落一条指向别的电脑的行。
  let current: UploadTarget
  try {
    current = await resolveUploadTarget(ctx, input.taskId)
  } catch (error) {
    await cancelDaemonFile(ctx, target.computerId, input.taskId, created.canonicalPath)
    throw error
  }
  if (current.computerId !== target.computerId || current.agentId !== target.agentId) {
    await cancelDaemonFile(ctx, target.computerId, input.taskId, created.canonicalPath)
    throw new RpcError('WorkfileTargetMissing', '上传目标已变化，请重新上传')
  }

  let row: typeof workfiles.$inferSelect | undefined
  try {
    const [inserted] = await db
      .insert(workfiles)
      .values({
        computerId: target.computerId,
        sourceTaskId: input.taskId,
        sourceAgentId: target.agentId,
        canonicalPath: created.canonicalPath,
        filename,
        extension: workfileExtension(filename),
        createdAt: stamp(),
      })
      .returning()
    row = inserted
  } catch (error) {
    await cancelDaemonFile(ctx, target.computerId, input.taskId, created.canonicalPath)
    throw error
  }
  if (!row) {
    await cancelDaemonFile(ctx, target.computerId, input.taskId, created.canonicalPath)
    throw new RpcError('InternalError', '工作区文件创建失败')
  }
  return { workfileRef: createWorkfileRef(row) }
}

const workfileUploadCancel: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ taskId: IdSchema, workfileRef: z.string().min(1) }), raw)
  assertActorNotReadOnly(ctx, 'workfile/upload/cancel')
  const actor = await requireRepoReadActor(ctx)
  const db = ctx.deps.db.orm
  await assertTaskAttachmentReadable(db, input.taskId, actor)
  const location = parseWorkfileRef(input.workfileRef)
  const [row] = await db.select().from(workfiles).where(eq(workfiles.id, location.id)).limit(1)
  if (!row) return { cancelled: true }
  if (Number(row.sourceTaskId) !== input.taskId || !workfileLocationMatches(row, location))
    throw new RpcError('WorkfileReferenceMismatch', '工作区文件引用与任务不匹配')
  await cancelDaemonFile(ctx, Number(row.computerId), input.taskId, row.canonicalPath)
  await db.delete(workfiles).where(eq(workfiles.id, row.id))
  return { cancelled: true }
}

/** chunk 是原始字节路由（不是 JSON RPC）；鉴权/权限在 app-builder 里先做。 */
export async function handleWorkfileUploadChunk(
  ctx: HandlerCtx,
  input: {
    taskId: number
    workfileRef: string
    offset: number
    totalBytes: number
    body: Uint8Array
    signal?: AbortSignal
  },
): Promise<{ receivedBytes: number }> {
  assertActorNotReadOnly(ctx, 'workfile/upload/chunk')
  const actor = await requireRepoReadActor(ctx)
  const db = ctx.deps.db.orm
  await assertTaskAttachmentReadable(db, input.taskId, actor)
  const location = parseWorkfileRef(input.workfileRef)
  const [row] = await db.select().from(workfiles).where(eq(workfiles.id, location.id)).limit(1)
  if (!row) throw new RpcError('ObjectNotFound', '文件已失效，请重试上传')
  if (Number(row.sourceTaskId) !== input.taskId || !workfileLocationMatches(row, location))
    throw new RpcError('WorkfileReferenceMismatch', '工作区文件引用与任务不匹配')
  const [task] = await db
    .select({ status: tasks.status })
    .from(tasks)
    .where(eq(tasks.id, input.taskId))
    .limit(1)
  if (task?.status !== 'open') throw new RpcError('TaskClosed', '任务已关闭，不能再上传')
  const [computer] = await db
    .select({ tokenHash: computers.tokenHash })
    .from(computers)
    .where(and(eq(computers.id, Number(row.computerId)), isNull(computers.deletedAt)))
    .limit(1)
  if (!computer || computer.tokenHash === null)
    throw new RpcError('ComputerOffline', '电脑离线，等电脑上线后再上传')

  try {
    return await ctx.deps.daemonClient.uploadChunk(
      Number(row.computerId),
      {
        taskId: input.taskId,
        canonicalPath: row.canonicalPath,
        offset: input.offset,
      },
      input.body,
      ctx.requestId,
      input.signal,
    )
  } catch (error) {
    mapDaemonUploadError(error)
  }
}

export function registerWorkfileUploadRoutes(register: Register) {
  register('workfile/upload/start', workfileUploadStart)
  register('workfile/upload/cancel', workfileUploadCancel)
}
