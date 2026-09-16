import type {
  SearchRebuildOperation,
  SearchStatusResponse,
  ServerConfigListResponse,
  ServerConfigUpdateEntry,
  ServerConfigUpdateResponse,
} from '../../schemas/search-api'
import type { HttpClient } from '../http-transport'

export class SearchModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  status(): Promise<SearchStatusResponse> {
    return this.#http.post('search/status')
  }

  rebuild(): Promise<SearchRebuildOperation> {
    return this.#http.post('search/rebuild')
  }

  config(): Promise<ServerConfigListResponse> {
    return this.#http.post('serverConfig/list')
  }

  updateConfig(entries: ServerConfigUpdateEntry[]): Promise<ServerConfigUpdateResponse> {
    return this.#http.post('serverConfig/update', { entries })
  }
}
