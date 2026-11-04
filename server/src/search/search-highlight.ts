export type SearchText = {
  parts: Array<{ text: string; highlighted: boolean }>
}

export function parseHighlightedText(value: string, start: string, end: string): SearchText {
  const parts: SearchText['parts'] = []
  let cursor = 0
  while (cursor < value.length) {
    const open = value.indexOf(start, cursor)
    if (open === -1) {
      if (value.indexOf(end, cursor) !== -1) throw new Error('InvalidSearchHighlight')
      parts.push({ text: value.slice(cursor), highlighted: false })
      cursor = value.length
      continue
    }
    if (open > cursor) parts.push({ text: value.slice(cursor, open), highlighted: false })
    const contentStart = open + start.length
    const close = value.indexOf(end, contentStart)
    if (close === -1) throw new Error('InvalidSearchHighlight')
    parts.push({ text: value.slice(contentStart, close), highlighted: true })
    cursor = close + end.length
  }
  return { parts }
}

/**
 * 选出卡片摘要要展示的片段：只有正文片段本身带高亮时才返回它，否则返回空 parts，
 * 界面据此不渲染摘要行（避免「标题 + 同一行标题」重复）。
 *
 * 不能用 kind 判断：描述/事件文档也可能只命中标题，那时 content 不含高亮，
 * 拿它当摘要会显示一段与查询无关的正文。
 */
export function selectSearchMatch(
  formatted: { content?: string },
  start: string,
  end: string,
): SearchText {
  const content = formatted.content
  if (content === undefined || !content.includes(start)) return { parts: [] }
  return parseHighlightedText(content, start, end)
}
