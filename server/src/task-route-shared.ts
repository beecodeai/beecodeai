import { eq } from 'drizzle-orm'
import { objectNotFound } from './business-shared.js'
import { tasks } from './db/schema.js'
import type { RpcHandler } from './rpc.js'
import type { TaskTransaction } from './task-events.js'

export type ServerDb = Parameters<RpcHandler>[0]['deps']['db']['orm']
export async function requiredTask(tx: TaskTransaction, taskId: number) {
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1)
  if (!task) objectNotFound('task', taskId)
  return task
}
