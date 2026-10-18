import { z } from 'zod'
import type { HttpClient } from '../http-transport.js'

export const HumanUserSchema = z.object({
  id: z.number().int().positive(),
  email: z.string(),
  displayName: z.string(),
  status: z.enum(['active', 'disabled']),
  // 旧 Server 不返回该字段：按成员处理，避免新 App 连旧 Server 时登录/初始化直接失败。
  isSuperAdmin: z.boolean().optional().default(false),
  // 只读演示账号：只能浏览。旧 Server 不返回，按普通账号处理。
  isReadOnly: z.boolean().optional().default(false),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
})

export type HumanUser = z.infer<typeof HumanUserSchema>

const AuthSessionSchema = z.object({
  id: z.number().int().positive(),
  createdAt: z.number().int().nonnegative(),
})

const SessionResultSchema = z.object({
  token: z.string().min(1),
  user: HumanUserSchema,
  authSession: AuthSessionSchema,
})

const MeResultSchema = z.object({ user: HumanUserSchema, authSession: AuthSessionSchema })

export type HumanSessionResult = z.infer<typeof SessionResultSchema>
export type HumanMeResult = z.infer<typeof MeResultSchema>

export class AuthModule {
  private readonly http: HttpClient
  constructor(http: HttpClient) {
    this.http = http
  }

  bootstrap(params: {
    bootstrapCode: string
    email: string
    displayName: string
    password: string
  }): Promise<HumanSessionResult> {
    return this.http
      .post('auth/bootstrap', params, undefined, { token: null })
      .then((value) => SessionResultSchema.parse(value))
  }

  login(params: { email: string; password: string }): Promise<HumanSessionResult> {
    return this.http
      .post('auth/login', params, undefined, { token: null })
      .then((value) => SessionResultSchema.parse(value))
  }

  me(): Promise<HumanMeResult> {
    return this.http.post('auth/me').then((value) => MeResultSchema.parse(value))
  }

  logout(token: string): Promise<{ success: true }> {
    return this.http.post('auth/logout', {}, undefined, { token })
  }

  changePassword(params: {
    currentPassword: string
    newPassword: string
  }): Promise<{ success: true }> {
    return this.http.post('auth/changePassword', params)
  }

  completeInvite(params: {
    email: string
    inviteCode: string
    displayName: string
    password: string
  }): Promise<HumanSessionResult> {
    return this.http
      .post('auth/completeInvite', params, undefined, { token: null })
      .then((value) => SessionResultSchema.parse(value))
  }

  completePasswordReset(params: {
    email: string
    resetCode: string
    password: string
  }): Promise<HumanSessionResult> {
    return this.http
      .post('auth/completePasswordReset', params, undefined, { token: null })
      .then((value) => SessionResultSchema.parse(value))
  }
}
