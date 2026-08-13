import { taskRow } from './business-shared.js'
import { type HandlerCtx, RpcError, type RpcHandler } from './rpc.js'

function rows(ctx: HandlerCtx, table: 'tasks' | 'sessions') {
  return new Map(
    (ctx.deps.db.sqlite.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]).map(
      (row) => [String(row.id), row],
    ),
  )
}
function changed(before: Record<string, unknown> | undefined, after: Record<string, unknown>) {
  return !before || JSON.stringify(before) !== JSON.stringify(after)
}
export class Router {
  private readonly handlers = new Map<string, RpcHandler>()
  register<P, R>(method: string, handler: RpcHandler<P, R>): void {
    if (this.handlers.has(method)) throw new Error(`DuplicateMethod:${method}`)
    this.handlers.set(method, handler as RpcHandler)
  }
  methods(): string[] {
    return [...this.handlers.keys()].sort()
  }
  async dispatch(
    ctx: HandlerCtx,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const handler = this.handlers.get(method)
    if (!handler) throw new RpcError('MethodNotFound', `Method not found: ${method}`)
    const tasksBefore = rows(ctx, 'tasks')
    const sessionsBefore = rows(ctx, 'sessions')
    const maxEventBefore = (
      ctx.deps.db.sqlite.prepare('SELECT COALESCE(MAX(id),0) AS id FROM task_events').get() as {
        id: number
      }
    ).id
    const result = await handler(ctx, params)
    const publishProjections = !method.startsWith('daemon/')
    for (const [id, task] of rows(ctx, 'tasks'))
      if (publishProjections && changed(tasksBefore.get(id), task))
        ctx.deps.globalEvents.publish({
          type: tasksBefore.has(id) ? 'task.updated' : 'task.created',
          task: taskRow(task),
        })
    for (const [id, session] of rows(ctx, 'sessions'))
      if (publishProjections && changed(sessionsBefore.get(id), session))
        ctx.deps.globalEvents.publish({
          type: sessionsBefore.has(id) ? 'session.updated' : 'session.created',
          session,
        })
    const events = ctx.deps.db.sqlite
      .prepare('SELECT * FROM task_events WHERE id>? ORDER BY id')
      .all(maxEventBefore) as Record<string, unknown>[]
    for (const event of events)
      ctx.deps.taskEvents.publish({
        ...event,
        id: Number(event.id),
        task_id: String(event.task_id),
      })
    return result
  }
}
