/**
 * 首跑问候：正文里的 @ 和成员指令由同一个 agentId 一次生成。
 *
 * 「正文 @ 智能体 → assign_agent」只有一处实现（mergeMentionedAgentChanges，任务输入条与
 * 创建弹层共用）。首跑以前自己拼正文、手写成员指令，等于第三份规则：服务端从 45338 起不再
 * 从评论正文推断成员，首跑评论因此不带成员，任务没有会话、小爪也不会执行（task 45464）。
 * 这里不再另写规则，两处分支都只调用它。
 */
import type { TaskAgentChange } from '@/lib/sdk/modules/task'
import { mergeMentionedAgentChanges } from '@/lib/task-agent-changes'

export const FIRST_COMMENT_TEXT = '你好，我是你的负责人。简单介绍一下你自己，再说说你能帮我做什么。'

/** 首跑创建出的智能体固定叫「小爪」；正文 @ 与成员指令用同一个 agentId。 */
export function firstComment(agentId: number): {
  content: string
  agentChanges: TaskAgentChange[]
} {
  return {
    content: `[@小爪](mention://agent/${agentId}) ${FIRST_COMMENT_TEXT}`,
    agentChanges: mergeMentionedAgentChanges([agentId], []),
  }
}
