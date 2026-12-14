/**
 * mention 的显示前缀：输入区 chip 与正文 Markdown 序列化共用的唯一来源，
 * 标题提取（markdown-plain-text）按同一张表判断要丢掉 / 去掉哪个标记。
 *
 * 正文里写进 Markdown 的是 `[前缀+名字](mention://类型/id)`：
 * - 成员 / 用户：`@名字`（称呼，表示这件事交给谁）
 * - 凭证：`🔑 名字`、代码库：`📚 名字`（编辑器加的类型标记）
 * - 附件 / 任务 / 记忆 / workfile / 团队没有前缀，链接文字就是名字
 *
 * 标题是纯文本摘要：类型标记不进标题（详情页已有凭证卡、代码库字段），
 * 成员 / 用户的名字本身是归属信息，也不进标题。规则见 markdown-plain-text.ts。
 *
 * 反方向（历史 Markdown 解析成输入区节点）另有一处前缀剥离，见
 * mention-editor.tsx 的 parseMarkdownToNodes：它按「任意已知标记」剥、并对 `@@名字`
 * 这类历史脏数据容错。新增 / 修改前缀时两处一起看。
 */
export type MentionCategory = 'agent' | 'credential' | 'repo' | 'user'

export const MENTION_PREFIX: Record<MentionCategory, string> = {
  agent: '@',
  user: '@',
  credential: '🔑',
  repo: '📚',
}
