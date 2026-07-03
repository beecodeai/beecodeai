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

export interface DaemonMemorySession {
  session_id: string
  task_id: string
  agent_id: string
  runtime_type: string
  workdir: string
  rss_bytes: number
  process_count: number
  task_title?: string
  agent_display_name?: string
}

export interface DaemonMemory {
  platform: string
  daemon: {
    pid: number
    rss_bytes: number
    heap_used: number
    heap_total: number
    external: number
    array_buffers: number
  }
  system: {
    total_bytes: number
    free_bytes: number
    used_bytes: number
  }
  sessions: DaemonMemorySession[]
  unattributed: {
    rss_bytes: number
    process_count: number
    note: string
  }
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

  memory(): Promise<DaemonMemory> {
    return this.#http.post('daemon/memory')
  }

  restartOpencodeServer(): Promise<RestartResult> {
    return this.#http.post('daemon/restartOpencodeServer')
  }
}
