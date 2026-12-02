/**
 * 过程消息摘要：把 Markdown 正文压成适合两行阅读的纯文本。
 *
 * 只做语义替换（标题、列表、代码块、图片、表格、链接、成对的行内标记），不做字符级截断——
 * 两行的截断交给浏览器，宽度不同（390 / 1280）时看到的内容自然不同。
 */

/** 表格分隔行：只有连字符、冒号、竖线的行。用 RegExp 构造，避免 Tailwind 把它当成任意值类名。 */
const TABLE_SEPARATOR_PATTERN = ['^\\s*\\|?', '[', '-', ':', '\\s', '|', ']+\\|\\s*$'].join('')
const TABLE_SEPARATOR_TEST = new RegExp(TABLE_SEPARATOR_PATTERN)
const TABLE_ROW = /^\s*\|(.+)\|\s*$/

/** 标签的常见同义说法：正文开头出现时一并去掉，避免同一条记录说两遍。 */
const TAG_SYNONYMS: Record<string, string[]> = {
  审查通过: ['审查通过', '通过审查', '通过了'],
  审查不通过: ['审查不通过', '退回实施', '退回了提案', '不通过', '退回'],
  变更合并: ['变更已合并'],
  子任务: ['子任务'],
}

/** 行内代码、粗体、斜体、删除线：只去掉成对的标记，内部文字保留。 */
function stripInlineMarkup(text: string): string {
  return (
    text
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      // 双下划线在词内（Task__init__）不是粗体，只有两侧都有边界才算配对标记
      .replace(/(?<![\w])__([^_]+)__(?![\w])/g, '$1')
      .replace(/~~([^~]+)~~/g, '$1')
      .replace(/\*([^*\s][^*]*)\*/g, '$1')
      // 词内下划线（task_briefing）不算强调，只去两侧都有边界的配对下划线
      .replace(/(?<![\w])_([^_\s][^_]*)_(?![\w])/g, '$1')
  )
}

/** 表格折叠成一行：单元格用「·」连，行与行用「；」分开，分隔行丢掉。 */
function foldTables(content: string): string {
  const output: string[] = []
  let rows: string[] = []
  const flush = () => {
    if (rows.length === 0) return
    output.push(rows.join('；'))
    rows = []
  }
  for (const line of content.split('\n')) {
    if (TABLE_SEPARATOR_TEST.test(line)) continue
    const row = TABLE_ROW.exec(line)
    if (row) {
      rows.push(
        row[1]
          .split('|')
          .map((cell) => cell.trim())
          .filter(Boolean)
          .join(' · '),
      )
      continue
    }
    flush()
    output.push(line)
  }
  flush()
  return output.join('\n')
}

/** 摘要开头重复了标签（或它的同义说法）时去掉这一段；去掉后为空则保留原文，避免正文空白。 */
export function stripTagPrefix(summary: string, tag: string | undefined): string {
  if (!tag) return summary
  const trimmed = summary.trimStart()
  const candidates = TAG_SYNONYMS[tag] ?? [tag]
  for (const candidate of candidates) {
    if (!trimmed.startsWith(candidate)) continue
    const rest = trimmed
      .slice(candidate.length)
      .replace(/^[：:，,。.、\s]+/, '')
      .trim()
    // 正文只有标签词时保留原文：宁可重复一次，也不要留一行空白。
    return rest || summary
  }
  return summary
}

/** 摘要：保留「标题：正文」的语义，其余 Markdown 语法换成可读文本。 */
export function compactSummary(content: string): string {
  const folded = foldTables(
    content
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
      .replace(/^\s*>\s?/gm, ''),
  )
  // 中文冒号后不留空格；折叠空白
  return stripInlineMarkup(folded)
    .replace(/：\s+/g, '：')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/：$/, '')
}
