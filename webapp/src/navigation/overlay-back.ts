type OverlayBackHandler = () => void

const handlers: OverlayBackHandler[] = []

/** 注册覆盖层返回处理器；后注册者优先。返回注销函数（必须在卸载/关闭时调用）。 */
export function pushOverlayBackHandler(handler: OverlayBackHandler): () => void {
  handlers.push(handler)
  return () => {
    const index = handlers.lastIndexOf(handler)
    if (index >= 0) handlers.splice(index, 1)
  }
}

/** 由最上层覆盖层消费返回事件；无覆盖层时返回 false。 */
export function consumeOverlayBack(): boolean {
  const handler = handlers.at(-1)
  if (!handler) return false
  handler()
  return true
}
