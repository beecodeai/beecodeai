import * as React from 'react'

type LayerRef = { readonly current: Element | null }

/**
 * 打开中的弹层，用来判断「这次外点属于哪一层」。
 *
 * 子弹层（代码库 / 成员 / 重复设置）和创建层是同级 portal，Radix 不把它们算成分支：
 * 点子弹层的遮罩时，父层同样会收到「点外面」，于是一次点击关掉两层、还弹出草稿确认。
 * 这里只让最上层弹层响应外点：子层开着时，父层把外点事件拦掉（preventDefault），
 * 由子层自己关闭。遮罩、内容、任何 DOM 结构都不参与判断，子弹层换外壳也不会漏。
 *
 * 「最上」按弹层内容的文档顺序判断：Radix portal 按打开顺序挂到 body 尾部，后打开的在后。
 * 触摸时 Radix 把外点判定推迟到 click，那时子弹层可能已经因为选中而卸载——所以要在
 * pointerdown 捕获阶段先把当时的栈顶记下来，handler 里只跟这个快照比。
 */
const openLayers = new Set<LayerRef>()
let topLayerAtPointerDown: Element | null = null

function rememberTopLayer() {
  let top: Element | null = null
  for (const ref of openLayers) {
    const element = ref.current
    if (!element) continue
    if (!top || top.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) {
      top = element
    }
  }
  topLayerAtPointerDown = top
}

if (typeof document !== 'undefined') {
  document.addEventListener('pointerdown', rememberTopLayer, true)
}

/**
 * 注册当前弹层，返回「本层是不是这次触摸的最上层」的判定。
 *
 * 只在弹层真正打开时入栈（enabled），关闭 / 卸载时出栈。外壳组件常常一直渲染，
 * 必须由知道 open 状态的一层传 enabled，否则关闭的弹层也会占着栈顶。
 */
export function useTopLayer(enabled: boolean, ref: LayerRef): () => boolean {
  React.useEffect(() => {
    if (!enabled) return
    openLayers.add(ref)
    return () => {
      openLayers.delete(ref)
    }
  }, [enabled, ref])

  return React.useCallback(
    () => ref.current !== null && ref.current === topLayerAtPointerDown,
    [ref],
  )
}
