import type { PullRequestMergeResult, PullRequestSnapshot } from '../../schemas/pull-request.js'
import type { HttpClient } from '../http-transport.js'

/** Explicit URL-only API; the target Computer is authoritative for every URL parse. */
export class PullRequestModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  view(params: { task_id: string; session_id: string; url: string }): Promise<PullRequestSnapshot> {
    return this.#http.post('pull-request/view', params)
  }

  merge(params: {
    task_id: string
    session_id: string
    url: string
    author_type: 'human'
  }): Promise<PullRequestMergeResult> {
    return this.#http.post('pull-request/merge', params)
  }
}
