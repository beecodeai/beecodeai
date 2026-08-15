import type { PullRequestMergeResult, PullRequestSnapshot } from '../../schemas/pull-request.js'
import type { HttpClient } from '../http-transport.js'

/** Task-scoped API; the Server resolves the executor Session for every operation. */
export class PullRequestModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  view(params: { taskId: string; url: string }): Promise<PullRequestSnapshot> {
    return this.#http.post('pullRequest/view', params)
  }

  merge(params: { taskId: string; url: string }): Promise<PullRequestMergeResult> {
    return this.#http.post('pullRequest/merge', params)
  }
}
