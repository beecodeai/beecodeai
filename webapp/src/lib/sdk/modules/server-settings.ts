import type { HttpClient } from '../http-transport'

/** 服务器级产品设置；目前只有“运行统计”一个开关。 */
export interface ServerSettingsView {
  reportUsageStats: boolean
  updatedAt: number | null
}

export class ServerSettingsModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  get(): Promise<ServerSettingsView> {
    return this.#http.post('serverSettings/get')
  }

  update(reportUsageStats: boolean): Promise<ServerSettingsView> {
    return this.#http.post('serverSettings/update', { reportUsageStats })
  }
}
