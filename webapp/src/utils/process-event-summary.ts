/**
 * 过程消息摘要：把 Markdown 正文压成适合两行阅读的纯文本。
 *
 * 只做语义替换（标题、列表、代码块、图片、表格、链接），不做字符级截断——
 * 两行的截断交给浏览器，宽度不同（390 / 1280）时看到的内容自然不同。
 */

/** 标签的常见同义说法：正文开头出现时一并去掉，避免同一条记录说两遍。 */
const TAG_SYNONYMS: Record<string, string[]> = {
  审查通过: ['审查通过', '通过审查', '通过了'],
  审查不通过: ['审查不通过', '退回实施', '退回了提案', '不通过', '退回'],
  变更合并: ['变更已合并'],
  子任务: ['子任务'],
}

/** 摘要开头重复了标签（或它的同义说法）时去掉这一段。 */
export function stripTagPrefix(summary: string, tag: string | undefined): string {
  if (!tag) return summary
  const trimmed = summary.trimStart()
  const candidates = TAG_SYNONYMS[tag] ?? [tag]
  for (const candidate of candidates) {
    if (!trimmed.startsWith(candidate)) continue
    return trimmed
      .slice(candidate.length)
      .replace(/^[：:，,。.、\s]+/, '')
      .trim()
  }
  return summary
}

/** 摘要：保留「标题：正文」的语义，其余 Markdown 语法换成可读文本。 */
export function compactSummary(content: string): string {
  const text = content
    .replace(/\r\n/g, '\n')
    // 围栏代码块先折叠成标记，避免整段代码占满两行
    .replace(/```[\s\S]*?(```|$)/g, '〔代码〕')
    // 图片保留来源名，没有替代文字就写「图片」
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_match, alt: string) =>
      alt.trim() ? `[图片：${alt.trim()}]` : '[图片]',
    )
    // 链接只留链接文字；mention 也走这里
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // 标题换成「标题：」，和后面的正文接上
    .replace(/^#{1,6}\s+(.+)$/gm, '$1：')
    // 列表项换成「· 」
    .replace(/^\s*[-*+]\s+/gm, '· ')
    .replace(/^\s*\d+\.\s+/gm, '')
    // 引用符号
    .replace(/^\s*>\s?/gm, '')
    // 表格分隔行（字符拆开拼成 RegExp，避免 Tailwind 把这段正则当成任意值类名扫描进 CSS）
    .replace(new RegExp(['^\\s*\\|?', '[', '-', ':', '\\s', '|', ']+\\|\\s*$'].join(''), 'gm'), '')
    // 表格内容行留单元格文字
    .replace(/^\s*\|(.+)\|\s*$/gm, (_match, row: string) =>
      row
        .split('|')
        .map((cell) => cell.trim())
        .filter(Boolean)
        .join(' · '),
    )
    // 行内强调与行内代码
    .replace(/[*_~`]/g, '')
    // 中文冒号后不留空格
    .replace(/：\s+/g, '：')
    .replace(/\s+/g, ' ')
    .trim()
  // 只有标题、没有正文时去掉结尾冒号
  return text.replace(/：$/, '')
}
