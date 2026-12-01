/**
 * Agent 类型 — Server RPC API 的 Agent 响应
 */

export interface AgentResponse {
  id: number
  computerId: number
  name: string
  providerId: number | null
  builtinModel: string | null
  modelId: string | null
  modelApi: import('./provider-api').ModelApi | null
  reasoningEffort: string | null
  toolsMode: 'native' | 'ptc' | 'codemode' | null
  /** 0–100；null = 未显式设置，由应用/引擎默认。 */
  contextCompactionPercent: number | null
  description: string
  runtimeType: string
  order: number | null
  createdAt: number
  updatedAt: number
  /** owner 账号状态（additive）：disabled = 展示“已停用”，客户端据此过滤候选。 */
  ownerStatus?: 'active' | 'disabled'
  /** 模型展示信息：agent/list 返回；create/update 响应不带（可选）。 */
  modelProviderName?: string | null
  modelKind?: 'provider' | 'builtin'
  modelName?: string | null
}

/** Agent 列表页专用投影（agent/list { view: 'overview' }） */
export interface AgentOverviewResponse extends AgentResponse {
  computerName: string
  ownerUserId: number | null
  ownerDisplayName: string | null
  modelProviderName: string | null
  modelKind: 'provider' | 'builtin'
  modelName: string | null
}

export interface CreateAgentParams {
  name: string
  computerId: number
  providerId?: number | null
  /** Runtime 内置模型名称，与 providerId 互斥 */
  builtinModel?: string
  modelId?: string | null
  modelApi?: import('./provider-api').ModelApi | null
  reasoningEffort?: string | null
  /** 工具呈现模式；候选按 runtime（DSH: native/ptc，Pi: native/codemode），未选择即该 runtime 的默认 */
  toolsMode?: 'native' | 'ptc' | 'codemode' | null
  /** 0–100；省略/null = 不落显式值 */
  contextCompactionPercent?: number | null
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
  /** 工具呈现模式；候选按 runtime（DSH: native/ptc，Pi: native/codemode），未选择即该 runtime 的默认 */
  toolsMode?: 'native' | 'ptc' | 'codemode' | null
  /** 0–100；省略/null = 不落显式值 */
  contextCompactionPercent?: number | null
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
  return branch.kind === 'unborn' ? `${branch.name}（初始）` : branch.name
}
