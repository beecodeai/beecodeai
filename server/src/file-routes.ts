import { z } from 'zod'
import { parse, type Register } from './business-shared.js'
import { assertFileRefReadable } from './file-access.js'
import { createFileAccessPaths } from './human-file-access.js'
import { requireRepoReadActor } from './repo-visibility.js'
import { RpcError, type RpcHandler } from './rpc.js'

const createAccessUrl: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ ref: z.string().min(1) }).strict(), raw)
  if (!ctx.humanFileSigner)
    throw new RpcError('AuthenticationRequired', 'Human authentication is required', undefined, 401)
  const actor = await requireRepoReadActor(ctx)
  await assertFileRefReadable(ctx.deps.db.orm, actor, input.ref)
  const paths = createFileAccessPaths(ctx.humanFileSigner, [input.ref])
  const accessPath = Object.values(paths)[0]
  if (!accessPath) throw new RpcError('InvalidParams', 'Unsupported file reference')
  return { accessPath }
}

export function registerFileRoutes(register: Register): void {
  register('file/createAccessUrl', createAccessUrl)
}
