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

/** 失败列表里的代码库项；giteaRepoName 非空 + gitUrl 空 = Gitea 仓库不可用。 */
export interface GiteaRepoSyncFailure {
  kind: 'repo'
  id: number
  name: string
  teamName: string
  gitUrl: string | null
  giteaRepoName: string | null
  error: string
}

/** 失败列表里的团队项；deleted + error 空 = 已删团队仍保留映射（同步未完成）。 */
export interface GiteaTeamSyncFailure {
  kind: 'team'
  id: number
  name: string
  deleted: boolean
  error: string | null
}

export interface GiteaSyncFailures {
  repos: GiteaRepoSyncFailure[]
  teams: GiteaTeamSyncFailure[]
}

export interface GiteaRetrySyncParams {
  kind: 'repo' | 'team'
  id: number
}

export interface GiteaRetrySyncResult {
  kind: 'repo' | 'team'
  id: number
  ok: boolean
  errorCode: string | null
  error: string | null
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
  orgName: string | null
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
