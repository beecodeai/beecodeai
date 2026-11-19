/**
 * 评论/事件高度预估 — 用于 react-virtuoso heightEstimates
 *
 * 基于内容特征（长度、代码块、图片、表格）逐条预估 item 渲染高度，
 * 让 Virtuoso 在 item 进入视口前就能计算出接近真实值的 scrollHeight，
 * 减少"首次渲染测量 → 修正总高度 → 滚动位置跳动"的连锁反应。
 *
 * 预估不需要完全精确——Virtuoso 在 item 渲染后会通过 ResizeObserver 用
 * 真实高度替换预估值。关键是让初始估计足够接近，避免大幅修正。
 */

import { hasTaskEventContent } from './task-event-content.js'

/** 每条事件渲染时固定的 chrome 高度（padding + 头像行 + 气泡 padding） */
const FIXED_CHROME = 48

/** 手机屏幕宽度下每行约容纳的中文字符数（17px 字体, ~375px 内容宽度） */
const CHAR_PER_LINE = 22

/** 行高（项目使用 leading-relaxed, 约 24px） */
const LINE_HEIGHT = 24

/** 每个代码块额外高度（代码块 chrome + 行内 padding） */
const CODE_BLOCK_EXTRA = 60

/** 每张图片额外高度（max-height 200px + margin） */
const IMAGE_EXTRA = 208

/** 每个表格行额外高度 */
const TABLE_ROW_EXTRA = 36

/** prose 相邻块元素折算后的垂直间距 */
const PROSE_BLOCK_GAP = 16

/** prose 标题比普通文本行多出的字号和间距 */
const PROSE_HEADING_EXTRA = 16

/**
 * 预估一条评论事件的渲染高度
 *
 * 策略：纯文本按字符数估算行数；代码块、图片、表格按数量叠加额外高度。
 * 所有正则匹配都是轻量操作，在 useMemo 中批量执行不会阻塞渲染。
 */
export function estimateCommentHeight(content: string): number {
  const text = content ?? ''
  const charCount = text.length
  const lines = Math.max(1, Math.ceil(charCount / CHAR_PER_LINE))
  let height = FIXED_CHROME + lines * LINE_HEIGHT

  // 代码块：每对 ``` 计为一个代码块
  const codeBlockCount = Math.floor((text.match(/```/g) || []).length / 2)
  height += codeBlockCount * CODE_BLOCK_EXTRA

  // 图片：每个 ![...](...) 为一个图片
  const imageCount = (text.match(/!\[/g) || []).length
  height += imageCount * IMAGE_EXTRA

  // 表格行：每行以 |...| 形式
  const tableRowCount = (text.match(/^\|.*\|$/gm) || []).length
  height += tableRowCount * TABLE_ROW_EXTRA

  // Typography 为段落和标题引入了真实的垂直间距。排除代码块后计数，
  // 避免把 fenced code 中的空行或 Markdown 符号误当成 prose 元素。
  const proseText = text.replace(/```[\s\S]*?(?:```|$)/g, '')
  const proseBlockCount = proseText.trim()
    ? proseText
        .trim()
        .split(/\n\s*\n/)
        .filter(Boolean).length
    : 0
  height += Math.max(0, proseBlockCount - 1) * PROSE_BLOCK_GAP

  const headingCount = (proseText.match(/^#{1,6}\s+\S/gm) || []).length
  height += headingCount * PROSE_HEADING_EXTRA

  return Math.round(height)
}

/**
 * Agent 评论折叠态高度上限（160vh，取典型手机屏幕 700px 的 160%）
 * Virtuoso 渲染后会用 ResizeObserver 修正为真实值，这里只需接近即可。
 */
const AGENT_COLLAPSED_MAX_HEIGHT = Math.round(700 * 1.6) + 40 // 1160px，含展开按钮高度

/**
 * 预估 displayEvents 中每条 item 的高度
 *
 * 系统事件高度固定较小（~56px），评论事件按内容预估。
 * Agent 评论在折叠态下高度被 max-h-[160vh] 限制，预估时加上上限。
 */
export function estimateEventHeights(
  events: { type: string; content?: string; authorType?: string }[],
): number[] {
  return events.map((e) => {
    const hasCommentCard = hasTaskEventContent(e)
    if (!hasCommentCard) return 56
    const height = estimateCommentHeight(e.content ?? '')
    // Agent 长评论默认折叠，预估高度不超过折叠上限
    if (
      (e.authorType === 'agent' || e.authorType === 'programToken') &&
      height > AGENT_COLLAPSED_MAX_HEIGHT
    ) {
      return AGENT_COLLAPSED_MAX_HEIGHT
    }
    return e.type === 'comment' || e.type === 'task_created' ? height : height + 40
  })
}
