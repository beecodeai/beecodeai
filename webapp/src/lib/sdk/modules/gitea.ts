import type { GiteaSsoTicket, GiteaTestConnectionResponse } from '../../schemas/gitea-api'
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

  /** 取一次性 SSO 交接 URL；App 不接触 GITEA_URL / 登录源名。 */
  ssoTicket(): Promise<GiteaSsoTicket> {
    return this.#http.post('oidc/ssoTicket')
  }
}
