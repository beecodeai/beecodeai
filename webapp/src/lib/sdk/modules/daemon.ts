/**
 * Daemon 模块 — daemon 自身能力
 *
 * POST /api/daemon/{action}
 */

import type { HttpClient } from '../http-transport.js'

export interface DaemonInfo {
  version: string
  uptime: number
  pid: number
  nodeVersion: string
  registeredRuntimes: string[]
  supportedRuntimes: readonly string[]
  openCodeServer: {
    initialized: boolean
    running: boolean
    url: string | null
    providerCount: number
  }
  opencodeAgentCount: number
  totalAgents: number
  totalProviders: number
}

export interface RestartResult {
  ok: boolean
  providerCount: number
  providerIds: string[]
}

export class DaemonModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  ping(): Promise<{ pong: true }> {
    return this.#http.post('daemon/ping')
  }

  info(): Promise<DaemonInfo> {
    return this.#http.post('daemon/info')
  }

  restartOpencodeServer(): Promise<RestartResult> {
    return this.#http.post('daemon/restartOpencodeServer')
  }
}
