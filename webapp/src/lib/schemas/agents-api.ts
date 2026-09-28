/**
 * Agent 类型 — Server RPC API 的 Agent 响应
 */

export interface AgentResponse {
  id: number
  computerId: number
  memoryPoolId: number | null
  name: string
  providerId: number | null
  builtinModel: string | null
  modelId: string | null
  modelApi: import('./provider-api').ModelApi | null
  reasoningEffort: string | null
  toolsMode: 'native' | 'ptc' | null
  description: string
  runtimeType: string
  /** Runtime 展示名（Server 单点目录；未知 type 为 null） */
  runtimeName?: string | null
  order: number | null
  createdAt: number
  updatedAt: number
}

/** Agent 列表页专用投影（agent/list { view: 'overview' }） */
export interface AgentOverviewResponse extends AgentResponse {
  computerName: string
  ownerUserId: number | null
  ownerDisplayName: string | null
  modelProviderName: string | null
  modelKind: 'provider' | 'builtin'
  modelName: string | null
  canManage: boolean
}

export interface CreateAgentParams {
  name: string
  computerId: number
  memoryPoolId?: number
  providerId?: number | null
  /** Runtime 内置模型名称，与 providerId 互斥 */
  builtinModel?: string
  modelId?: string | null
  modelApi?: import('./provider-api').ModelApi | null
  reasoningEffort?: string | null
  /** 工具呈现模式；仅 DSH 有候选，未选择即 PTC */
  toolsMode?: 'native' | 'ptc' | null
  description?: string
  /** Runtime 类型，默认 'claude'。创建后不可修改 */
  runtimeType?: string
  order?: number | null
}

export interface UpdateAgentParams {
  name?: string
  providerId?: number | null
  /** Runtime 内置模型名称，与 providerId 互斥 */
  builtinModel?: string
  modelId?: string | null
  modelApi?: import('./provider-api').ModelApi | null
  reasoningEffort?: string | null
  /** 工具呈现模式；仅 DSH 有候选，未选择即 PTC */
  toolsMode?: 'native' | 'ptc' | null
  description?: string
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
