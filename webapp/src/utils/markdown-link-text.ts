/**
 * Markdown 链接文本的清理与还原。
 *
 * 评论、附件、凭证、内联图片都写进同一份 Markdown，链接文字必须能安全往返：
 * - 清理：只有 ASCII 字符可能破坏 Markdown 结构（非 ASCII 天然安全，全部保留）；
 *   下划线是文件名的一部分，按原文转义成 \_（渲染后仍是 _）；
 *   去掉首尾符号（开头 . / _ 保留，保住 .env、__init__.py 的文件名语义）。
 * - 还原：解析 Markdown 回节点时把 \_ 还原成 _，否则文件名会带着反斜杠显示。
 */

/** 清理 Markdown 链接文字：去掉可能破坏语法的 ASCII 符号，转义下划线。 */
export function sanitizeLinkText(name: string): string {
  return name
    .replace(/[^\P{ASCII}a-zA-Z0-9.() _-]/gu, '')
    .replace(/^[^\p{L}\p{N}._]+/u, '')
    .replace(/[^\p{L}\p{N}_]+$/u, '')
    .replace(/_/g, '\\_')
}

/** 还原链接文字里被转义的下划线。 */
export function restoreLinkText(text: string): string {
  return text.replace(/\\_/g, '_')
}
