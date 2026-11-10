import { z } from 'zod'
import type { HttpClient } from '../http-transport.js'
import { type HumanUser, HumanUserSchema } from './auth.js'

const ActionResultSchema = z.object({
  actionId: z.number().int().positive(),
  expiresAt: z.number().int().nonnegative(),
})

export type AccountAction = {
  id: number
  actionType: 'invite' | 'password_reset'
  status: 'pending' | 'used' | 'revoked' | 'expired'
  account: string
  userId: number | null
  expiresAt: number
  consumedAt: number | null
  revokedAt: number | null
  createdByUserId: number
  createdAt: number
}

export class UserModule {
  private readonly http: HttpClient
  constructor(http: HttpClient) {
    this.http = http
  }

  async list(status?: 'active' | 'disabled'): Promise<HumanUser[]> {
    const items: HumanUser[] = []
    let cursor: string | undefined
    do {
      const value = await this.http.post<{ items: unknown[]; nextCursor?: string | null }>(
        'user/list',
        { status, limit: 100, cursor },
      )
      items.push(...value.items.map((item) => HumanUserSchema.parse(item)))
      cursor = value.nextCursor ?? undefined
    } while (cursor)
    return items
  }

  setSuperAdmin(id: number, isSuperAdmin: boolean): Promise<HumanUser> {
    return this.http
      .post('user/setSuperAdmin', { id, isSuperAdmin })
      .then((value) => HumanUserSchema.parse(value))
  }

  setReadOnly(id: number, isReadOnly: boolean): Promise<HumanUser> {
    return this.http
      .post('user/setReadOnly', { id, isReadOnly })
      .then((value) => HumanUserSchema.parse(value))
  }

  disable(id: number, disabled: boolean): Promise<HumanUser> {
    return this.http
      .post('user/disable', { id, disabled })
      .then((value) => HumanUserSchema.parse(value))
  }

  async createInvite(account: string) {
    const value = await this.http.post('user/createInvite', { account })
    return ActionResultSchema.extend({ inviteCode: z.string(), inviteUrl: z.string() }).parse(value)
  }

  async createPasswordReset(userId: number) {
    const value = await this.http.post('user/createPasswordReset', { userId })
    return ActionResultSchema.extend({ resetCode: z.string(), resetUrl: z.string() }).parse(value)
  }

  listAccountActions(params: Record<string, unknown> = {}): Promise<{
    items: AccountAction[]
    nextCursor: string | null
  }> {
    return this.http.post('user/listAccountActions', { ...params, limit: 100 })
  }

  revokeAccountAction(id: number): Promise<{ revoked: true }> {
    return this.http.post('user/revokeAccountAction', { id })
  }

  revokeSessions(userId: number): Promise<{ revokedCount: number }> {
    return this.http.post('user/revokeSessions', { userId })
  }
}
