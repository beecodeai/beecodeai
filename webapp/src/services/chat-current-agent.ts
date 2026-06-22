/**
 * chat-current-agent.ts — 当前展示 Agent 的 ID 管理
 *
 * 独立模块，避免 chat-refs ↔ chat-store 循环依赖。
 * chat-refs 通过 getCurrentAgentId() 获取当前 Agent ID，
 * 不需要依赖 chat-store。
 */

let _currentAgentId: string | null = null
let _chatVisible = false

/** 获取当前展示的 Agent ID */
export function getCurrentAgentId(): string | null {
  return _currentAgentId
}

/** 设置当前展示的 Agent ID */
export function setCurrentAgentId(agentId: string | null): void {
  _currentAgentId = agentId
}

/** Chat 页面是否可见（已挂载） */
export function isChatVisible(): boolean {
  return _chatVisible
}

/** 设置 Chat 页面可见状态（直接修改模块变量，同步生效，不经过 React） */
export function setChatVisible(visible: boolean): void {
  _chatVisible = visible
}
