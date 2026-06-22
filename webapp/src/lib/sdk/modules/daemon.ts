/**
 * Daemon 模块 — daemon 自身能力
 *
 * POST /api/daemon/{action}
 */

import type { HttpClient } from '../http-transport.js'

export class DaemonModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  ping(): Promise<{ pong: true }> {
    return this.#http.post('daemon/ping')
  }
}
