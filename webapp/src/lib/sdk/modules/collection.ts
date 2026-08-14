/**
 * Collection 模块 — Collection 资源 CRUD
 *
 * POST /api/collection/{action}
 */

import type {
  CollectionResponse,
  CreateCollectionParams,
  UpdateCollectionParams,
} from '../../schemas/index.js'
import type { HttpClient } from '../http-transport.js'

export class CollectionModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  list(): Promise<CollectionResponse[]> {
    return this.#http
      .post('collection/list')
      .then((response) => (response as { items: CollectionResponse[] }).items)
  }

  get(params: { id: number }): Promise<CollectionResponse> {
    return this.#http.post('collection/get', { ...params })
  }

  create(params: CreateCollectionParams): Promise<CollectionResponse> {
    return this.#http.post('collection/create', { ...params })
  }

  update(params: UpdateCollectionParams): Promise<CollectionResponse> {
    return this.#http.post('collection/update', { ...params })
  }

  delete(params: { id: number }): Promise<{ deleted: true }> {
    return this.#http.post('collection/delete', { ...params })
  }
}
