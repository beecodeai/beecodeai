import { z } from 'zod'
import { readBackupStatus, resolveBackupStatusDir } from './backup-status.js'
import { parse, type Register } from './business-shared.js'
import type { RpcHandler } from './rpc.js'

/** 只读：宿主自动备份状态 + 失败/未执行判定。仅超管（route-audience = superadmin）。 */
const paramsSchema = z.object({ cursor: z.string().min(1).max(300).optional() }).strict()

const backupStatus: RpcHandler = async (_ctx, raw) => {
  const params = parse(paramsSchema, raw)
  return readBackupStatus(resolveBackupStatusDir(), params)
}

export function registerBackupRoutes(register: Register): void {
  register('server/backup/status', backupStatus)
}
