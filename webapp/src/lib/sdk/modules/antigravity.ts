import type {
  AntigravityAuthStartResult,
  AntigravityAuthSubmitCodeResult,
} from '../../schemas/runtime-api.js'
import type { HttpClient } from '../http-transport.js'

export class AntigravityModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  authStart(params: {
    computerId: number
    attemptId?: string
  }): Promise<AntigravityAuthStartResult> {
    return this.#http.post('antigravity/authStart', params, 25_000)
  }

  /** 提交授权码 / 回调 URL；CLI 最多等 90s，服务端预算 100s。 */
  authSubmitCode(params: {
    computerId: number
    attemptId: string
    code: string
  }): Promise<AntigravityAuthSubmitCodeResult> {
    return this.#http.post('antigravity/authSubmitCode', params, 120_000)
  }

  authCancel(params: { computerId: number; attemptId: string }): Promise<{ cancelled: boolean }> {
    return this.#http.post('antigravity/authCancel', params)
  }

  /** 退出这台电脑上的 Google Antigravity 账号；要起一次 CLI，给 25s。 */
  authLogout(params: { computerId: number }): Promise<{ loggedOut: boolean }> {
    return this.#http.post('antigravity/authLogout', params, 25_000)
  }
}
