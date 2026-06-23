/**
 * Markdown mention 提取 — 从 markdown 内容中提取 mention:// 协议链接
 *
 * 支持的 mention 格式（Markdown 链接）：
 * - Agent: `[@agent_id](mention://agent/agent_id)`
 * - Task:  `[#task_id](mention://task/task_id)`
 *
 * 使用 marked lexer 解析 markdown AST，递归遍历提取 link tokens，
 * 避免正则误匹配。
 */
import { lexer, type Token } from 'marked'

export interface MentionedAgents {
  agent_ids: string[]
}

export interface MentionedTasks {
  task_ids: string[]
}

export interface ExtractedMentions {
  agent_ids: string[]
  task_ids: string[]
}

/**
 * 不应被自动分配为 Agent 的 mention ID 列表。
 *
 * 例如 Agent 评论中 `@boss` 仅表示通知 Boss，不是分配 Agent。
 */
export const EXCLUDED_MENTION_AGENT_IDS: ReadonlySet<string> = new Set(['boss'])

/**
 * 从 markdown 内容中提取所有 mention:// 协议链接
 *
 * @param content — markdown 文本
 * @returns 提取到的 agent_ids 和 task_ids（已去重）
 */
export function extractMentions(content: string): ExtractedMentions {
  if (!content) return { agent_ids: [], task_ids: [] }

  const tokens = lexer(content)
  const agentIds = new Set<string>()
  const taskIds = new Set<string>()

  walkTokens(tokens, (token) => {
    if (token.type === 'link' && token.href) {
      const parsed = parseMentionUrl(token.href)
      if (parsed) {
        if (parsed.kind === 'agent') agentIds.add(parsed.id)
        if (parsed.kind === 'task') taskIds.add(parsed.id)
      }
    }
  })

  return {
    agent_ids: [...agentIds],
    task_ids: [...taskIds],
  }
}

/**
 * 仅提取可分配的 agent IDs（便捷方法）
 *
 * 自动排除 EXCLUDED_MENTION_AGENT_IDS 中的 ID（如 @boss 仅表示通知，不是分配）。
 */
export function extractMentionedAgentIds(content: string): string[] {
  return extractMentions(content).agent_ids.filter(
    (id) => !EXCLUDED_MENTION_AGENT_IDS.has(id),
  )
}

/**
 * 仅提取 task IDs（便捷方法）
 */
export function extractMentionedTaskIds(content: string): string[] {
  return extractMentions(content).task_ids
}

/**
 * 解析 mention:// 协议 URL
 *
 * 格式：mention://agent/{id} 或 mention://task/{id}
 */
function parseMentionUrl(href: string): { kind: 'agent' | 'task'; id: string } | null {
  if (!href.startsWith('mention://')) return null

  const rest = href.slice('mention://'.length)
  const slashIdx = rest.indexOf('/')
  if (slashIdx <= 0) return null

  const kind = rest.slice(0, slashIdx)
  const id = rest.slice(slashIdx + 1)

  if (!id) return null

  if (kind === 'agent') return { kind: 'agent', id }
  if (kind === 'task') return { kind: 'task', id }
  return null
}

/**
 * 递归遍历 marked tokens 树（包括 inline tokens）
 */
function walkTokens(tokens: Token[], callback: (token: Token) => void): void {
  for (const token of tokens) {
    callback(token)
    if ('tokens' in token && Array.isArray(token.tokens)) {
      walkTokens(token.tokens as Token[], callback)
    }
    if ('items' in token && Array.isArray(token.items)) {
      for (const item of token.items) {
        callback(item)
        if ('tokens' in item && Array.isArray(item.tokens)) {
          walkTokens(item.tokens as Token[], callback)
        }
      }
    }
  }
}
