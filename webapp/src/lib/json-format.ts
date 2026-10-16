/**
 * JSON 附件阅读态的展示格式化。
 *
 * 用 jsonc-parser 的 format()：基于词法扫描、只插入空白、不重建 token，原始数字字面量原样保留。
 * 对比 JSON.parse + JSON.stringify 会把大整数 12345678901234567890 改写成 12345678901234567000。
 *
 * format() 返回 edits，这里用一次线性扫描套用：jsonc-parser 的 applyEdits() 是超线性的，
 * 200KB JSON 就要十几秒，大文件会直接卡死。
 */
import { format, type ParseError, parse } from 'jsonc-parser'

/** 无损格式化 JSON 文本；非法 JSON 或深嵌套等病态输入原样返回。 */
export function formatJsonForPreview(text: string): string {
  try {
    const errors: ParseError[] = []
    // 先用 parse 判错：format 对非法 JSON 也会改空白。深嵌套时 parse 的递归栈先于 format 爆掉。
    parse(text, errors)
    if (errors.length > 0) return text
    const edits = format(text, undefined, { tabSize: 2, insertSpaces: true, eol: '\n' })
    let out = ''
    let pos = 0
    for (const edit of edits) {
      out += text.slice(pos, edit.offset) + edit.content
      pos = edit.offset + edit.length
    }
    return out + text.slice(pos)
  } catch {
    // parse/format 递归爆栈（深嵌套）等异常：原样显示，不打断预览
    return text
  }
}

/**
 * 阅读态最多渲染的格式化文本长度。
 * 超过时只渲染前面一段：格式化后的多行文本排版成本随行数增长——真机实测格式化后 3.27MB /
 * 约 20 万行在 Android 10 WebView 上要 ~6s 才画完，会明显卡顿；截断到 512KB 约 1s。
 */
export const MAX_JSON_RENDER_LENGTH = 512 * 1024

/** 按行边界截断格式化文本；返回截断后的文本和是否发生截断。 */
export function clampJsonForRender(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_JSON_RENDER_LENGTH) return { text, truncated: false }
  const cut = text.lastIndexOf('\n', MAX_JSON_RENDER_LENGTH)
  return { text: text.slice(0, cut > 0 ? cut : MAX_JSON_RENDER_LENGTH), truncated: true }
}
