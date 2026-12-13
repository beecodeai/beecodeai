import { z } from 'zod'
import { BuildIdSchema } from './build-id'
import {
  DaemonResourceSchema,
  RuntimeInfoSchema,
  SystemDependencyInfoSchema,
} from './computer-capabilities'

/** daemon 升级态：ok 最近一次成功；installing 已置目标等待 host；failed 最近一次失败。 */
export const DaemonSyncStatusSchema = z.enum(['ok', 'installing', 'failed'])

export const ComputerSchema = z.object({
  id: z.number().int().positive().safe(),
  name: z.string(),
  reachability: z.enum(['unknown', 'online', 'offline']),
  lastSeenAt: z.number().nullable(),
  ownerUserId: z.number().int().positive().safe().nullable(),
  ownerDisplayName: z.string().nullable(),
  deletedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  daemonInstalledBuildId: z.string().nullable(),
  daemonSyncStatus: DaemonSyncStatusSchema.nullable(),
  daemonLatestBuildId: z.string().nullable(),
})
export type Computer = z.infer<typeof ComputerSchema>
export const SkillListItemSchema = z.object({
  name: z.string(),
  description: z.string().nullable(),
})
export const SkillListSchema = z.object({ items: SkillListItemSchema.array() })
export type SkillListItem = z.infer<typeof SkillListItemSchema>

export const CreateComputerResultSchema = z.object({
  computerId: z.number().int().positive().safe(),
})
export type CreateComputerResult = z.infer<typeof CreateComputerResultSchema>

const InstallCommandSchema = z.object({ posix: z.string().min(1), windows: z.string().min(1) })
const DaemonInstallConfigSchema = z.string().regex(/^beecodeai_[A-Za-z0-9_-]+$/)

export const InstallOptionSchema = z.object({
  /** 这条安装方式使用的服务器地址（完整 URL）。 */
  serverUrl: z.string().min(1),
  /** 配置码：serverUrl + 这台电脑 + 注册码。 */
  daemonInstallConfig: DaemonInstallConfigSchema,
  /** 无制品时为 null。 */
  installCommand: InstallCommandSchema.nullable(),
})
export type InstallOption = z.infer<typeof InstallOptionSchema>

export const InstallConfigResultSchema = z.object({
  computerId: z.number().int().positive().safe(),
  expiresAt: z.number(),
  // 由 Server 单点拼装：无制品时为 null。
  buildId: BuildIdSchema.nullable(),
  /** 每种可用地址一份安装方式；第一项是默认项（优先非回环，部署本身只有回环时就是回环）。 */
  installOptions: z.array(InstallOptionSchema).min(1),
})
export type InstallConfigResult = z.infer<typeof InstallConfigResultSchema>

export const PrepareInstallConfigResultSchema = z.object({
  code: z.string().regex(/^beecodeai_[A-Za-z0-9_-]+$/),
  serverUrl: z.string().min(1),
  computerId: z.number().int().positive().safe(),
  name: z.string(),
  expiresAt: z.number(),
})
export type PrepareInstallConfigResult = z.infer<typeof PrepareInstallConfigResultSchema>

export const DeleteComputerResultSchema = z.object({ deleted: z.literal(true) })

/**
 * computer/status 是「这台电脑当前状态」的唯一读接口：
 * daemon 不在线时不再抛 ComputerOffline，而是返回 online:false + 持久化升级态。
 */
export const ComputerStatusSchema = z.object({
  ok: z.literal(true),
  computerId: z.number().int().positive().safe(),
  online: z.boolean(),
  instanceId: z.string().min(1).optional(),
  buildId: BuildIdSchema.optional(),
  installedBuildId: z.string().nullable(),
  latestBuildId: z.string().nullable(),
  versions: z.array(BuildIdSchema),
  upToDate: z.boolean(),
  platform: z.string().nullable(),
  arch: z.string().nullable(),
  syncStatus: DaemonSyncStatusSchema.nullable(),
  lastError: z.string().nullable(),
  lastSyncAt: z.number().nullable(),
})
export type ComputerStatus = z.infer<typeof ComputerStatusSchema>

export const UpgradeDaemonResultSchema = z.object({
  accepted: z.literal(true),
  buildId: z.string().min(1),
})
export type UpgradeDaemonResult = z.infer<typeof UpgradeDaemonResultSchema>

export const ComputerResourceSchema = DaemonResourceSchema
export type ComputerResource = z.infer<typeof ComputerResourceSchema>

export const ComputerRuntimeInfoSchema = z.object({
  items: z.array(RuntimeInfoSchema),
  dependencies: z.array(SystemDependencyInfoSchema).optional(),
})
export type ComputerRuntimeInfo = z.infer<typeof ComputerRuntimeInfoSchema>
