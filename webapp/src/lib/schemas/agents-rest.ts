/**
 * Agent 类型 — daemon REST API 的 Agent 响应
 */

export interface AgentResponse {
  id: string
  provider_id: string
  builtin_model: string
  description: string
  runtime_type: string
  message_delivery_mode: 'external' | null
  message_delivery_script: string | null
  order: number | null
  deleted_at: number | null
  created_at: number
  updated_at: number
}

export interface CreateAgentParams {
  id: string
  provider_id?: string
  /** Runtime 内置模型名称，与 provider_id 互斥 */
  builtin_model?: string
  description?: string
  /** Runtime 类型，默认 'claude'。创建后不可修改 */
  runtime_type?: string
  message_delivery_mode?: 'external' | null
  message_delivery_script?: string | null
  order?: number | null
}

export interface UpdateAgentParams {
  provider_id?: string
  /** Runtime 内置模型名称，与 provider_id 互斥 */
  builtin_model?: string
  description?: string
  message_delivery_script?: string
  order?: number | null
}

export type GitBranch =
  | { kind: 'branch'; name: string }
  | { kind: 'detached'; oid: string }
  | { kind: 'unborn'; name: string }
export interface GitChange {
  code: string
  path: string
  oldPath?: string
}
export type GitStatusResult =
  | { status: 'git'; branch: GitBranch; isClean: boolean; changes: GitChange[] }
  | { status: 'not_git' }
  | {
      status: 'error'
      reason: 'timeout' | 'output_limit' | 'git_not_found' | 'command_failed'
      message: string
    }

export function getGitBranchLabel(branch: GitBranch): string {
  if (branch.kind === 'detached') return `HEAD (${branch.oid.slice(0, 7)})`
  return branch.kind === 'unborn' ? `${branch.name} (initial)` : branch.name
}
