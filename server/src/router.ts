import { type HandlerCtx, RpcError, type RpcHandler } from './rpc.js'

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
    return handler(ctx, params)
  }
}
