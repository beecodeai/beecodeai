import type { AcceptanceScenario } from './acceptance-contract.js'

export function acceptanceScenarioPrompt(
  scenario: Extract<
    AcceptanceScenario,
    'kickoff' | 'follow-up-and-tool' | 'interrupt-and-continue' | 'close-and-cleanup'
  >,
  nonce: string,
): string {
  const prompts = {
    kickoff: `请完成一次正常回复：只发布一条内容恰好为 ${nonce} 的任务评论，然后结束本轮。`,
    'follow-up-and-tool': `这是第一条指令。请回复任务评论 ${nonce}-ready，然后等待第二条指令。`,
    'interrupt-and-continue': `请执行一个复合动作：先发布任务评论 ${nonce}-started，再通过终端等待 30 秒；等待结束前不要发布完成评论。`,
    'close-and-cleanup': `请发布任务评论 ${nonce}，正常结束本轮，然后等待用户关闭当前会话。`,
  } satisfies Record<
    Extract<
      AcceptanceScenario,
      'kickoff' | 'follow-up-and-tool' | 'interrupt-and-continue' | 'close-and-cleanup'
    >,
    string
  >
  return prompts[scenario]
}

export function acceptanceFollowUpToolPrompt(nonce: string): string {
  return `这是第二条指令。请通过终端在当前工作区创建内容恰好为 ${nonce} 的文本文件，再为该文件创建 Workfile 引用，并发布一条只包含该 Workfile 链接的任务评论。`
}

export function acceptanceRecoveryPrompt(nonce: string): string {
  return `中断已结束。请发布一条内容恰好为 ${nonce} 的任务评论，然后正常结束本轮。`
}
