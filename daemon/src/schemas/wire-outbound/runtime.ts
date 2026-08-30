/**
 * Wire outbound schemas — runtime handlers
 */
import { z } from 'zod'

/** 单个模型条目 */
export const RuntimeModelInfoSchema = z.object({
  /** 模型标识（value），空字符串表示默认模型 */
  value: z.string(),
  /** 显示名称 */
  displayName: z.string(),
  /** 描述信息 */
  description: z.string(),
})
export type RuntimeModelInfo = z.infer<typeof RuntimeModelInfoSchema>

/** runtime/listModels 响应 */
export const RuntimeListModelsResponseSchema = z.object({
  /** 该 Runtime 是否支持内置模型 */
  supported: z.boolean(),
  /** 用户是否已登录（仅 supported=true 时有意义） */
  loggedIn: z.boolean(),
  /** 登录账号信息 */
  account: z
    .object({
      email: z.string().optional(),
      organization: z.string().optional(),
    })
    .nullable(),
  /** 可用模型列表，第一项为默认模型（value=""） */
  items: z.array(RuntimeModelInfoSchema),
  /** 空态提示文案（supported=false / 未登录 / 获取失败时由后端填充） */
  emptyMessage: z.string(),
})
export type RuntimeListModelsResponse = z.infer<typeof RuntimeListModelsResponseSchema>

export const ToolInstallResponseSchema = z.object({ installing: z.boolean() }).strict()
export type ToolInstallResponse = z.infer<typeof ToolInstallResponseSchema>
