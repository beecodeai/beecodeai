import { type HandlerCtx, RpcError, type RpcHandler } from './rpc.js'
export class Router {
  private readonly handlers = new Map<string, RpcHandler>()
  register<P, R>(method: string, handler: RpcHandler<P, R>): void {
    this.handlers.set(method, handler as RpcHandler)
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
