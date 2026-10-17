/** gitea/testConnection 成功响应；失败走 SdkError（code 见 server ErrorCode）。 */
export interface GiteaTestConnectionResponse {
  version: string
}

/** oidc/ssoTicket 响应：Server 已拼好整条 Gitea 入口 URL。 */
export interface GiteaSsoTicket {
  url: string
}

/** 设备 Gitea 身份状态；configured 只表示本机凭据在位，不代表可用。 */
export interface GiteaDeviceStatus {
  configured: boolean
  username?: string
  teaInstalled: boolean
  teaLoginConfigured: boolean
  gitIdentityConfigured: boolean
  warnings: string[]
}

export interface GiteaConfigureResult {
  username: string
  configuredAt: number
  teaInstalled: boolean
  teaLoginConfigured: boolean
  gitIdentityConfigured: boolean
  warnings: string[]
}

export interface GiteaClearResult {
  ok: true
  tokenRevoked: boolean
  deviceCleared: boolean
  warnings: string[]
}
