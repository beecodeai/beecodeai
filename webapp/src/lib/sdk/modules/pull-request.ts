import type {
  PullRequestComputerList,
  PullRequestMergeResult,
  PullRequestSnapshot,
} from '../../schemas/pull-request.js'
import type { PullRequestLink } from '../../schemas/task-events.js'
import type { HttpClient } from '../http-transport.js'

/** Agent calls use their caller Session; Human calls use a Server-resolved owned Computer. */
export class PullRequestModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  view(params: { taskId: number; url: string; computerId?: number }): Promise<PullRequestSnapshot> {
    return this.#http.post('pullRequest/view', params)
  }

  merge(params: {
    taskId: number
    url: string
    computerId?: number
  }): Promise<PullRequestMergeResult> {
    return this.#http.post('pullRequest/merge', params)
  }

  listComputers(params: { taskId: number }): Promise<PullRequestComputerList> {
    return this.#http.post('pullRequest/listComputers', params)
  }

  resolveLinks(params: { content: string }): Promise<{ items: PullRequestLink[] }> {
    return this.#http.post('pullRequest/resolveLinks', params)
  }
}
