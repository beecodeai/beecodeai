/**
 * 选择器 / 操作面板的锚点：记录「产生这次点击的元素」，桌面浮层贴住它展开。
 *
 * 为什么要全局记：选择器有 22 个调用点，触发器分散在表单行、胶囊、更多菜单里，
 * 逐个把 ref 穿到调用点既容易漏、也让调用方多背一个无关参数。这里只做一件事：
 * 在 pointerdown 时记下最近一次按下的可交互元素，打开浮层时取走。
 *
 * 有效期是一次点击：click 处理（可能打开浮层）跑完后清空，避免把更早的点击当成锚点。
 * 键盘触发（Enter / Space）没有 pointerdown，回落到 activeElement。
 */
const INTERACTIVE =
  'button, a, [role="button"], [role="option"], input, textarea, select, label, [data-picker-anchor]'

let candidate: HTMLElement | null = null
let installed = false

export function installPickerAnchorCapture(): void {
  if (installed || typeof document === 'undefined') return
  installed = true
  document.addEventListener(
    'pointerdown',
    (event) => {
      const target = event.target
      if (!(target instanceof Element)) return
      candidate =
        target.closest<HTMLElement>(INTERACTIVE) ?? (target instanceof HTMLElement ? target : null)
    },
    true,
  )
  // 捕获阶段先于组件的点击处理；延迟到本轮任务结束再清，浮层打开时还拿得到。
  document.addEventListener(
    'click',
    () => {
      setTimeout(() => {
        candidate = null
      }, 0)
    },
    true,
  )
}

/** 取本次点击的触发元素；没有（或已从 DOM 移除）时回落到当前焦点元素。 */
export function takePickerAnchor(): HTMLElement | null {
  if (candidate && document.contains(candidate)) return candidate
  const active = typeof document === 'undefined' ? null : document.activeElement
  // body / html 不算触发器：程序化打开的浮层宁可走居中对话框，也不贴到窗口左上角。
  if (
    active instanceof HTMLElement &&
    active !== document.body &&
    active !== document.documentElement
  ) {
    return active
  }
  return null
}
