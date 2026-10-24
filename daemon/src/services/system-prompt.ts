import { readFileSync } from 'node:fs'

const promptTemplate =
  typeof Bun === 'undefined'
    ? readFileSync(new URL('./system-prompt.md', import.meta.url), 'utf8')
    : (await import('./system-prompt.md', { with: { type: 'text' } })).default

/** Execution context materialized by Server for one local Runtime. */
export interface AgentContext {
  agent: { id: number; name: string; description: string }
  repo: {
    id: number
    repoType: string
    gitUrl: string | null
    branch: string
    description: string | null
    subdirectory: string | null
    localPath: string | null
  } | null
  taskId: number
  agentMemory?: string
  repoPreparationWarning?: string
}

/**
 * 固定系统提示词：无变量，所有会话字节相同。
 * Agent 身份、记忆、代码库由首条用户提示词注入（first-prompt.md）。
 */
export function buildSystemPrompt(): string {
  return promptTemplate
}
