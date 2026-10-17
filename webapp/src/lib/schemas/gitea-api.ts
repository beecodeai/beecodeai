/** gitea/testConnection 成功响应；失败走 SdkError（code 见 server ErrorCode）。 */
export interface GiteaTestConnectionResponse {
  version: string
}
