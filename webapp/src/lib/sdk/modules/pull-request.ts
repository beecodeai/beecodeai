import type { PullRequestMergeResult, PullRequestSnapshot } from '../../schemas/pull-request.js'
import type { HttpClient } from '../http-transport.js'

/** Explicit URL-only API; the target Computer is authoritative for every URL parse. */
export class PullRequestModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  view(params: { taskId: string; sessionId: string; url: string }): Promise<PullRequestSnapshot> {
    return this.#http.post('pullRequest/view', params)
  }

  merge(params: {
    taskId: string
    sessionId: string
    url: string
    authorType: 'human'
  }): Promise<PullRequestMergeResult> {
    return this.#http.post('pullRequest/merge', params)
  }
}
