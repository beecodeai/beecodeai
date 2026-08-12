import { parseInbound } from '../api-helpers'
import { getDatabase } from '../db/database'
import { getTask, updateTaskAutoFollowUp } from '../db/tasks'
import type { RpcHandler } from '../rpc'
import { ErrorCode, RpcError } from '../rpc'
import { TaskUpdateAutoFollowUpParamsSchema } from '../schemas/wire-inbound/task'
import { TaskRowSchema } from '../schemas/wire-outbound/tasks'
import { broadcastTaskUpdated } from './broadcast'

export const handleTaskUpdateAutoFollowUp: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound(
    'task/updateAutoFollowUp',
    TaskUpdateAutoFollowUpParamsSchema,
    rawParams,
  )
  const db = getDatabase()
  const task = getTask(db, params.id)
  if (!task) throw new RpcError('TaskNotFound', '任务不存在')

  if (params.author_type === 'agent') {
    if (params.enabled) {
      throw new RpcError(ErrorCode.PermissionDenied, 'Agent 不能开启自动跟进')
    }
    if (params.author_id !== task.reviewer_agent_id) {
      throw new RpcError(ErrorCode.PermissionDenied, '只有 reviewer 可以关闭自动跟进')
    }
  }

  if (task.auto_follow_up_enabled === params.enabled) return TaskRowSchema.parse(task)

  const updated = updateTaskAutoFollowUp(db, params.id, params.enabled, Date.now())
  if (!updated) throw new RpcError('TaskNotFound', '任务不存在')
  const result = TaskRowSchema.parse(updated)
  broadcastTaskUpdated(result)
  return result
}
