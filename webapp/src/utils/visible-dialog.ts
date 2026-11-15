/**
 * 页面上是否有可见的 Radix 弹层（菜单 / 对话框）。
 *
 * 覆盖层的 Esc 要先让给上面打开着的弹层：否则在缩放菜单里按 Esc 会把整个预览/标注关掉。
 * 只看 display / visibility；aria-hidden 的隐藏层不算。
 */
export function hasVisibleDialog(): boolean {
  if (typeof document === 'undefined') return false
  return Array.from(document.querySelectorAll('[role="dialog"]')).some((element) => {
    const style = window.getComputedStyle(element)
    return style.display !== 'none' && style.visibility !== 'hidden'
  })
}
