import type {
  CodeBuddyAuthEnvironment,
  CodeBuddyAuthLogoutResult,
  CodeBuddyAuthStartResult,
  CodeBuddyAuthStatusResult,
} from '../../schemas/runtime-api.js'
import type { HttpClient } from '../http-transport.js'

export class CodeBuddyModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  authStart(params: {
    computerId: number
    attemptId: string
    environment: CodeBuddyAuthEnvironment
  }): Promise<CodeBuddyAuthStartResult> {
    return this.#http.post('codebuddy/authStart', params, 25_000)
  }

  authStatus(params: {
    computerId: number
    attemptId: string
  }): Promise<CodeBuddyAuthStatusResult> {
    return this.#http.post('codebuddy/authStatus', params)
  }

  authCancel(params: { computerId: number; attemptId: string }): Promise<{ cancelled: boolean }> {
    return this.#http.post('codebuddy/authCancel', params)
  }

  /** 退出这台电脑上的 CodeBuddy 会话；要起一次 CLI，给 25s。 */
  authLogout(params: { computerId: number }): Promise<CodeBuddyAuthLogoutResult> {
    return this.#http.post('codebuddy/authLogout', params, 25_000)
  }
}
