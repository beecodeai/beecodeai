/**
 * ProgramToken 模块 — 程序令牌管理（个人设置）
 *
 * - list：只列当前用户未撤销的令牌（不含明文）
 * - create：返回一次明文令牌（bcpt.<id>.<secret>），之后只能 reveal
 * - reveal：按需解密；每次调用写审计
 * - revoke：立即生效，不删行（历史事件仍显示名字）
 *
 * 这些方法都是 human 档：程序令牌本身不能管理程序令牌。
 */
import type { HttpClient } from '../http-transport.js'

export interface ProgramTokenSummary {
  id: number
  name: string
  lastUsedAt: number | null
  createdAt: number
}

export interface CreatedProgramToken {
  id: number
  name: string
  token: string
  createdAt: number
}

export interface RevealedProgramToken {
  id: number
  name: string
  token: string
}

export class ProgramTokenModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  list(): Promise<ProgramTokenSummary[]> {
    return this.#http
      .post('programToken/list')
      .then((response) => (response as { items: ProgramTokenSummary[] }).items)
  }

  create(params: { name: string }): Promise<CreatedProgramToken> {
    return this.#http.post('programToken/create', { ...params })
  }

  /** 唯一明文入口：主动查看时调用；每次写审计。 */
  reveal(params: { id: number }): Promise<RevealedProgramToken> {
    return this.#http.post('programToken/reveal', { ...params })
  }

  revoke(params: { id: number }): Promise<{ id: number; revokedAt: number }> {
    return this.#http.post('programToken/revoke', { ...params })
  }
}
