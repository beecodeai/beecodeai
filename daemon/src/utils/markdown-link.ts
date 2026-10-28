/** 链接文字里只转义会破坏方括号语法的字符，其余原样保留。 */
export function escapeMarkdownLinkText(text: string): string {
  return text.replace(/([\\[\]])/g, '\\$1')
}

export type MentionKind = 'agent' | 'user' | 'task' | 'credential' | 'repo' | 'team' | 'memory'

/** 生成 mention Markdown 链接；Agent 原样粘贴到评论即可被识别。 */
export function formatMentionLink(label: string, kind: MentionKind, id: number | string): string {
  return `[${escapeMarkdownLinkText(label)}](mention://${kind}/${id})`
}
