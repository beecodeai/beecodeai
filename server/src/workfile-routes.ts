import { z } from 'zod'
import { parse, type Register, stamp } from './business-shared.js'
import { assertSessionBelongsToComputer, requireComputerPrincipal } from './computer-principal.js'
import { sessionAuthority } from './daemon-authority.js'
import { DaemonClientError } from './daemon-client.js'
import { daemonRpcError } from './daemon-error-mapping.js'
import { workfiles } from './db/schema.js'
import { resolveKnownContentType } from './mime-resolver.js'
import { requireRepoReadActor } from './repo-visibility.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { loadReadableWorkfile } from './workfile-access.js'
import { createWorkfileRef, workfileExtension } from './workfile-ref.js'

const validatedWorkfile = z.object({
  canonicalPath: z.string().min(1),
  filename: z.string().min(1),
})

function publicWorkfile(row: typeof workfiles.$inferSelect, mediaType: string) {
  return {
    id: row.id,
    computerId: row.computerId,
    sourceTaskId: row.sourceTaskId,
    sourceAgentId: row.sourceAgentId,
    filename: row.filename,
    extension: row.extension,
    createdAt: row.createdAt,
    workfileRef: createWorkfileRef(row),
    mediaType,
  }
}

const workfileCreate: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({ sessionId: z.number().int().positive(), candidatePath: z.string().min(1) }),
    raw,
  )
  // Agent 只能创建本机会话的 workfile：同库跨电脑的会话由 Router 的
  // assertSessionAccess 放行，这里按调用电脑收口。Human 无 computer principal，不适用。
  if (ctx.agentPrincipal)
    await assertSessionBelongsToComputer(ctx, input.sessionId, ctx.agentPrincipal.computerId)
  const authority = await sessionAuthority(ctx.deps.db.orm, input.sessionId)
  const computerId = Number(authority.computer.id)
  if (authority.computer.tokenHash === null) throw new RpcError('ComputerOffline', '电脑未注册')

  let validated: z.infer<typeof validatedWorkfile>
  try {
    validated = await ctx.deps.daemonClient.transient(
      computerId,
      'workfile/validate',
      input,
      validatedWorkfile,
      ctx.requestId,
    )
  } catch (error) {
    if (error instanceof DaemonClientError) {
      const rpcError = daemonRpcError(error)
      if (rpcError) throw rpcError
      if (error.code === 'ComputerOffline') throw new RpcError('ComputerOffline', '电脑离线')
      if (error.code === 'DaemonTimeout') throw new RpcError('DaemonTimeout', '工作区文件校验超时')
      throw new RpcError('InvalidDaemonResponse', '接入器返回了无效的工作区文件响应')
    }
    throw error
  }

  const extension = workfileExtension(validated.filename)
  // mediaType 只按扩展名解析：未知/无扩展名给通用二进制类型。读时（file/getMetadata）仍按内容探测，
  // 这里不额外调用 Daemon——transient API 只允许一次 direct Daemon 调用（workfile/validate）。
  const mediaType = resolveKnownContentType(validated.filename) ?? 'application/octet-stream'
  const [row] = await ctx.deps.db.orm
    .insert(workfiles)
    .values({
      computerId: Number(authority.computer.id),
      sourceTaskId: Number(authority.task.id),
      sourceAgentId: Number(authority.agent.id),
      canonicalPath: validated.canonicalPath,
      filename: validated.filename,
      extension,
      createdAt: stamp(),
    })
    .returning()
  if (!row) throw new RpcError('InternalError', '工作区文件创建失败')
  return publicWorkfile(row, mediaType)
}

/**
 * Workfile 资源元数据。与 workfile/create 返回同一份视图（同一个构造函数），
 * canonicalPath 只在调用方就是文件所属电脑时出现——别的电脑拿到也用不上，还会泄露对端目录结构。
 *
 * 不调用 Daemon：大小和按内容判定的类型属于读取期属性（file/getMetadata 的职责），
 * 这里给的是记录本身和按文件名解析的类型。
 */
const workfileGet: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ ref: z.string().min(1) }), raw)
  const actor = await requireRepoReadActor(ctx)
  const row = await loadReadableWorkfile(ctx.deps.db.orm, input.ref, actor)
  const principal = requireComputerPrincipal(ctx)
  const mediaType = resolveKnownContentType(row.workfile.filename) ?? 'application/octet-stream'
  return {
    ...publicWorkfile(row.workfile, mediaType),
    ...(principal.computerId === row.workfile.computerId
      ? { canonicalPath: row.workfile.canonicalPath }
      : {}),
  }
}

export function registerWorkfileRoutes(register: Register) {
  register('workfile/create', workfileCreate)
  register('workfile/get', workfileGet)
}
