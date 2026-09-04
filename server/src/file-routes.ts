import { z } from 'zod'
import { parse, type Register } from './business-shared.js'
import { createFileAccessPaths } from './human-file-access.js'
import { RpcError, type RpcHandler } from './rpc.js'

const createAccessUrl: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ ref: z.string().min(1) }).strict(), raw)
  if (!ctx.humanPrincipal)
    throw new RpcError('AuthenticationRequired', 'Human authentication is required', undefined, 401)
  const paths = await createFileAccessPaths(ctx.deps, ctx.humanPrincipal, [input.ref])
  const accessPath = paths[input.ref]
  if (!accessPath) throw new RpcError('InvalidParams', 'Unsupported file reference')
  return { accessPath }
}

export function registerFileRoutes(register: Register): void {
  register('file/createAccessUrl', createAccessUrl)
}
