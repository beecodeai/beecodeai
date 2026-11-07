/** gitea/testConnection 成功响应；失败走 SdkError（code 见 server ErrorCode）。 */
export interface GiteaTestConnectionResponse {
  version: string
}

/** oidc/ssoTicket 响应：Server 已拼好整条 Gitea 入口 URL。 */
export interface GiteaSsoTicket {
  url: string
}

/** gitea/syncSelf：App 关闭 Gitea WebView 后的兜底同步结果。 */
export interface GiteaSyncSelfResult {
  teams: number
  joined: number
  pending: boolean
  error: { code: string; message: string } | null
}

export type GiteaSyncKind = 'user' | 'computer' | 'team' | 'repo'

export interface GiteaSyncRecentError {
  kind: GiteaSyncKind
  name: string
  error: string
}

/** gitea/syncStatus：只读自动同步队列；不能自动收敛的错误不在其中。 */
export interface GiteaSyncStatus {
  configured: boolean
  pendingCount: number
  retryingCount: number
  recentErrors: GiteaSyncRecentError[]
}

export interface GiteaSyncAllResult {
  users: number
  computers: number
  teams: number
  repos: number
}

/** 配置任务阶段；仅 status=configuring 时有值。 */
export type GiteaStep = 'queued' | 'netrc' | 'git-identity' | 'tea-install' | 'tea-login'

export type GiteaTeaState = 'missing' | 'installed' | 'loggedIn'
export type GiteaGitIdentity = 'unset' | 'setOwner' | 'setOther'
export type GiteaStatusValue = 'not-configured' | 'configuring' | 'partial' | 'ready'

export interface GiteaMessage {
  level: 'info' | 'warning' | 'error'
  code: string
  message: string
}

/**
 * 设备 Gitea 身份状态：daemon 三个 RPC 与 Server 三个接口同形（T1 合同）。
 * status 四态由 daemon 从设备事实单一推导；Server 只合并自己的 messages，不重算。
 */
export interface GiteaStatus {
  status: GiteaStatusValue
  giteaUsername?: string
  tea: GiteaTeaState
  gitIdentity: GiteaGitIdentity
  messages: GiteaMessage[]
  step?: GiteaStep
}

/** 内置仓库卡：组织检查状态（server gitea/orgStatus）。 */
export type GiteaOrgState =
  | 'not-configured'
  | 'config-invalid'
  | 'org-missing'
  | 'ready'
  | 'no-permission'
  | 'unreachable'

/** 面向用户的原因枚举；客户端按它取固定文案，不解析 detail。 */
export type GiteaOrgReason =
  | 'missing-config'
  | 'invalid-url'
  | 'unreachable'
  | 'not-gitea'
  | 'http-error'
  | 'token-rejected'
  | 'not-admin'
  | 'org-scope'

export interface GiteaOrgStatus {
  orgName: string
  state: GiteaOrgState
  reason: GiteaOrgReason | null
  code: string | null
  /** 诊断详情（可能含 HTTP 状态 / required scope），只进「查看详情」。 */
  detail: string | null
  missing: string[]
}

export interface GiteaEnsureOrgResult extends GiteaOrgStatus {
  created: boolean
}
