import type { SearchRebuildOperation, SearchStatusResponse } from '../../schemas/search-api'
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
}
