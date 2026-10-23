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

export function selectSearchMatch(
  formatted: { kind: 'task' | 'event' | 'attachment'; title?: string; content?: string },
  start: string,
  end: string,
): SearchText {
  if (formatted.kind === 'event' && formatted.content !== undefined)
    return parseHighlightedText(formatted.content, start, end)
  const value =
    formatted.content?.includes(start) && formatted.content !== undefined
      ? formatted.content
      : (formatted.title ?? formatted.content ?? '')
  return parseHighlightedText(value, start, end)
}
