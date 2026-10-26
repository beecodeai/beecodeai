import type {
  GiteaEnsureOrgResult,
  GiteaOrgStatus,
  GiteaRetrySyncParams,
  GiteaRetrySyncResult,
  GiteaSsoTicket,
  GiteaSyncFailures,
  GiteaSyncSelfResult,
  GiteaTestConnectionResponse,
} from '../../schemas/gitea-api'
import type {
  ServerConfigListResponse,
  ServerConfigUpdateEntry,
  ServerConfigUpdateResponse,
} from '../../schemas/search-api'
import type { HttpClient } from '../http-transport'

/** Gitea 连接配置（serverConfig group='gitea'）与连接测试。 */
export class GiteaModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  config(): Promise<ServerConfigListResponse> {
    return this.#http.post('serverConfig/list', { group: 'gitea' })
  }

  updateConfig(entries: ServerConfigUpdateEntry[]): Promise<ServerConfigUpdateResponse> {
    return this.#http.post('serverConfig/update', { entries })
  }

  testConnection(): Promise<GiteaTestConnectionResponse> {
    return this.#http.post('gitea/testConnection')
  }

  /** 内置仓库卡：组织检查（只读）。失败也是状态，不抛业务错误。 */
  orgStatus(): Promise<GiteaOrgStatus> {
    return this.#http.post('gitea/orgStatus')
  }

  /** 内置仓库卡：组织初始化（不存在则建 private 组织）。 */
  ensureOrg(): Promise<GiteaEnsureOrgResult> {
    return this.#http.post('gitea/ensureOrg')
  }

  /** 取一次性 SSO 交接 URL；App 不接触 GITEA_URL / 登录源名。 */
  ssoTicket(): Promise<GiteaSsoTicket> {
    return this.#http.post('oidc/ssoTicket')
  }

  /** App 关闭 Gitea WebView 后的兜底：把自己加入已映射团队。 */
  syncSelf(): Promise<GiteaSyncSelfResult> {
    return this.#http.post('gitea/syncSelf')
  }

  /** 超管：同步失败列表（只读，不触发 Gitea 请求）。 */
  syncFailures(): Promise<GiteaSyncFailures> {
    return this.#http.post('gitea/syncFailures')
  }

  /** 超管：按单项重跑 syncRepo / syncTeam。 */
  retrySync(params: GiteaRetrySyncParams): Promise<GiteaRetrySyncResult> {
    return this.#http.post('gitea/retrySync', { ...params })
  }
}
