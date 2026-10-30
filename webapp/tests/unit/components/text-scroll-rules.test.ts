import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * `.text-scroll` 的源级契约。
 *
 * 只写 overflow-x 时，CSS 会把 overflow-y 计算成 auto；单行文字的行高舍入会留下
 * 1px 的纵向可滚动区，触摸从这一行开始纵向滑动会被它吃掉，外层列表不动（任务 #44449）。
 * jsdom 没有真实布局和触摸，无法在单测里复现滚动链；这里只锁住共享规则不被改回去。
 */
const css = readFileSync('src/index.css', 'utf8')

function ruleBlock(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? ''
}

describe('.text-scroll 横向滚动规则', () => {
  it('锁定纵向不滚动，避免 1px 溢出吞掉外层列表手势', () => {
    const block = ruleBlock('.text-scroll')
    expect(block).toContain('overflow-x: auto')
    expect(block).toContain('overflow-y: hidden')
  })
})
