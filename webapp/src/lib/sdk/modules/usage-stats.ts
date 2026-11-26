import type {
  ServerConfigListResponse,
  ServerConfigSource,
  ServerConfigUpdateEntry,
  ServerConfigUpdateResponse,
} from '../../schemas/search-api'
import type { HttpClient } from '../http-transport'

/** 运行统计开关的键：存在 serverConfigs 里，值为 'true' | 'false'。 */
const USAGE_STATS_KEY = 'BEECODEAI_SERVER_USAGE_STATS'

export interface UsageStatsView {
  enabled: boolean
  source: ServerConfigSource
}

/** 运行统计开关：读 serverConfig group=usage，写入 serverConfig/update。 */
export class UsageStatsModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  async get(): Promise<UsageStatsView> {
    const response = await this.#http.post<ServerConfigListResponse>('serverConfig/list', {
      group: 'usage',
    })
    const item = response.items.find((entry) => entry.key === USAGE_STATS_KEY)
    if (!item) throw new Error('运行统计配置缺失')
    return { enabled: item.value === 'true', source: item.source }
  }

  async setEnabled(enabled: boolean): Promise<UsageStatsView> {
    const entries: ServerConfigUpdateEntry[] = [
      { key: USAGE_STATS_KEY, value: enabled ? 'true' : 'false' },
    ]
    await this.#http.post<ServerConfigUpdateResponse>('serverConfig/update', { entries })
    return { enabled, source: 'database' }
  }
}
