import { extractMentions } from './markdown-mentions.js'

/**
 * 呈报判定（task 45405）。
 *
 * 呈报 = Agent 发的、正文直接 @ 用户的评论。这是唯一口径：
 * - webapp 折叠过程消息时读事件的 briefing 字段，不自己写正则；
 * - daemon 的审查提示读同一字段；
 * - 本轮的「有没有呈报」也走这里（被 @ 的用户在岗由调用方再判一层）。
 *
 * 程序令牌、用户、系统评论都不是呈报；`[名称](mention://user/1)` 这种普通引用不算，
 * 只有链接文字以 @ 开头才是直接 @。
 */
export function hasDirectUserMention(content: string | null | undefined): boolean {
  if (!content) return false
  return extractMentions(content).userIds.length > 0
}

/** 事件是否是呈报：comment + agent author + 正文直接 @ 用户。 */
export function isBriefingComment(event: {
  type: string
  authorType: string
  content?: string | null
}): boolean {
  if (event.type !== 'comment' || event.authorType !== 'agent') return false
  return hasDirectUserMention(event.content)
}
