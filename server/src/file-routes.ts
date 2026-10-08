import { z } from 'zod'
import { readAttachmentBinary } from './attachment-binary.js'
import { parse, type Register } from './business-shared.js'
import { assertFileRefReadable } from './file-access.js'
import { createFileAccessPaths } from './human-file-access.js'
import { requireRepoReadActor } from './repo-visibility.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { readWorkfileBinary } from './workfile-binary.js'

const fileRefSchema = z.object({ ref: z.string().min(1) })

const createAccessUrl: RpcHandler = async (ctx, raw) => {
  const input = parse(fileRefSchema, raw)
  if (!ctx.humanFileSigner)
    throw new RpcError('AuthenticationRequired', '需要用户账号登录', undefined, 401)
  const actor = await requireRepoReadActor(ctx)
  await assertFileRefReadable(ctx.deps.db.orm, actor, input.ref)
  const paths = createFileAccessPaths(ctx.humanFileSigner, [input.ref])
  const accessPath = Object.values(paths)[0]
  if (!accessPath) throw new RpcError('InvalidParams', '不支持的文件引用')
  return { accessPath }
}

/**
 * 文件元数据（附件与 Workfile 同一个接口）：只返回 mediaType/sizeBytes/filename，不返回地址、不返回正文。
 *
 * 预览用它替代原来的 HTTP HEAD：二进制 HEAD 没有响应体，失败时客户端读不到服务端的 {code,message}
 * 只能兜底成通用 HttpError；走 RPC 才能像其它接口一样带回稳定 code 与用户文案。
 * 分流与 createAccessUrl 一致：附件本地 stat+MIME（缺文件 404），Workfile 走 daemon 有界探测（离线 503）。
 */
const getMetadata: RpcHandler = async (ctx, raw) => {
  const input = parse(fileRefSchema, raw)
  const actor = await requireRepoReadActor(ctx)
  if (input.ref.startsWith('mention://attachment/')) {
    const result = await readAttachmentBinary(ctx, input.ref, actor, { head: true })
    return { mediaType: result.mediaType, sizeBytes: result.sizeBytes, filename: result.filename }
  }
  if (input.ref.startsWith('mention://workfile/')) {
    const result = await readWorkfileBinary(ctx, input.ref, actor, { head: true })
    return { mediaType: result.mediaType, sizeBytes: result.sizeBytes, filename: result.filename }
  }
  throw new RpcError('InvalidParams', '不支持的文件引用')
}

export function registerFileRoutes(register: Register): void {
  register('file/createAccessUrl', createAccessUrl)
  register('file/getMetadata', getMetadata)
}
