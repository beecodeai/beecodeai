/** gitea/testConnection 成功响应；失败走 SdkError（code 见 server ErrorCode）。 */
export interface GiteaTestConnectionResponse {
  version: string
}

/** oidc/ssoTicket 响应：Server 已拼好整条 Gitea 入口 URL。 */
export interface GiteaSsoTicket {
  url: string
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
