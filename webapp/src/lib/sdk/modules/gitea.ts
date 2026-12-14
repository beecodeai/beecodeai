import type {
  GiteaEnsureOrgResult,
  GiteaOrgStatus,
  GiteaSsoTicket,
  GiteaSyncAllResult,
  GiteaSyncSelfResult,
  GiteaSyncStatus,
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

  /**
   * 取一次性 SSO 交接 URL；App 不接触 GITEA_URL / 登录源名。
   * returnTo 是登录完成后回到的内置 Gitea 页面。
   */
  ssoTicket(returnTo?: string): Promise<GiteaSsoTicket> {
    return this.#http.post('oidc/ssoTicket', returnTo === undefined ? {} : { returnTo })
  }

  /** App 关闭 Gitea WebView 后的兜底：把自己加入已映射团队。 */
  syncSelf(): Promise<GiteaSyncSelfResult> {
    return this.#http.post('gitea/syncSelf')
  }

  /** 超管：自动同步状态（只读，不触发 Gitea 请求）。 */
  syncStatus(): Promise<GiteaSyncStatus> {
    return this.#http.post('gitea/syncStatus')
  }

  /** 超管：显式一次性登记全部存量。 */
  syncAll(): Promise<GiteaSyncAllResult> {
    return this.#http.post('gitea/syncAll')
  }
}
