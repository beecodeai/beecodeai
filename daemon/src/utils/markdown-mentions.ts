/**
 * Markdown mention 提取 — 从 markdown 内容中提取 mention:// 协议链接
 *
 * 支持的 mention 格式（Markdown 链接）：
 * - Agent:       `[@agent_id](mention://agent/agent_id)`
 * - Task:        `[#task_id](mention://task/task_id)`
 * - Credential:  `[@名称](mention://credential/id)`
 * - Repo:        `[@repo_id](mention://repo/repo_id)`
 *
 * 使用 marked lexer 解析 markdown AST，用官方 walkTokens 遍历提取 link tokens。
 * 官方 walkTokens 覆盖所有容器结构（段落、列表、引用块、表格单元格等），
 * 避免手写遍历漏掉某类容器（曾漏表格 header/rows）；也避免正则误匹配。
 */
import { lexer, walkTokens } from 'marked'

export interface MentionedAgents {
  agent_ids: string[]
}

export interface AgentMention {
  agent_id: string
  role: 'executor' | 'reviewer' | null
}

export interface MentionedTasks {
  task_ids: string[]
}

export interface ExtractedMentions {
  agent_ids: string[]
  task_ids: string[]
  credential_ids: string[]
  repo_ids: string[]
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
  if (!content) return { agent_ids: [], task_ids: [], credential_ids: [], repo_ids: [] }

  const tokens = lexer(content)
  const agentIds = new Set<string>()
  const taskIds = new Set<string>()
  const credentialIds = new Set<string>()
  const repoIds = new Set<string>()

  walkTokens(tokens, (token) => {
    if (token.type === 'link' && token.href) {
      const parsed = parseMentionUrl(token.href)
      if (parsed) {
        if (parsed.kind === 'agent') agentIds.add(parsed.id)
        if (parsed.kind === 'task') taskIds.add(parsed.id)
        if (parsed.kind === 'credential') credentialIds.add(parsed.id)
        if (parsed.kind === 'repo') repoIds.add(parsed.id)
      }
    }
  })

  return {
    agent_ids: [...agentIds],
    task_ids: [...taskIds],
    credential_ids: [...credentialIds],
    repo_ids: [...repoIds],
  }
}

/**
 * 仅提取可分配的 agent IDs（便捷方法）
 *
 * 自动排除 EXCLUDED_MENTION_AGENT_IDS 中的 ID（如 @boss 仅表示通知，不是分配）。
 */
export function extractMentionedAgentIds(content: string): string[] {
  return extractMentions(content).agent_ids.filter((id) => !EXCLUDED_MENTION_AGENT_IDS.has(id))
}

/** Extracts agent mentions in Markdown order, retaining validated role intent from the URL query. */
export function extractAgentMentions(content: string): AgentMention[] {
  if (!content) return []
  const mentions: AgentMention[] = []
  walkTokens(lexer(content), (token) => {
    if (token.type !== 'link' || !token.href) return
    let url: URL
    try {
      url = new URL(token.href)
    } catch {
      return
    }
    if (url.protocol !== 'mention:' || url.hostname !== 'agent') return
    const agentId = decodeURIComponent(url.pathname.slice(1))
    if (!agentId || EXCLUDED_MENTION_AGENT_IDS.has(agentId)) return
    const role = url.searchParams.get('role')
    mentions.push({
      agent_id: agentId,
      role: role === 'executor' || role === 'reviewer' ? role : null,
    })
  })
  return mentions
}

/**
 * 仅提取 task IDs（便捷方法）
 */
export function extractMentionedTaskIds(content: string): string[] {
  return extractMentions(content).task_ids
}

/**
 * 仅提取 credential IDs（便捷方法）
 */
export function extractMentionedCredentialIds(content: string): string[] {
  return extractMentions(content).credential_ids
}

/**
 * 仅提取 repo IDs（便捷方法）
 */
export function extractMentionedRepoIds(content: string): string[] {
  return extractMentions(content).repo_ids
}

/**
 * 解析 mention:// 协议 URL
 *
 * 格式：mention://agent/{id} 或 mention://task/{id} 或 mention://credential/{id} 或 mention://repo/{id}
 */
function parseMentionUrl(
  href: string,
): { kind: 'agent' | 'task' | 'credential' | 'repo'; id: string } | null {
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return null
  }
  if (url.protocol !== 'mention:') return null
  const kind = url.hostname
  const id = decodeURIComponent(url.pathname.slice(1))
  if (!kind || !id) return null

  if (kind === 'agent') return { kind: 'agent', id }
  if (kind === 'task') return { kind: 'task', id }
  if (kind === 'credential') return { kind: 'credential', id }
  if (kind === 'repo') return { kind: 'repo', id }
  return null
}
