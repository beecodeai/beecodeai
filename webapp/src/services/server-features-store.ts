import { create } from 'zustand'
import type { ServerHealth } from '@/lib/sdk/modules/server'

/**
 * 部署级能力开关的全局副本（SSOT）。
 *
 * 目前只有 Gitea：值只由 server/health 的 giteaEnabled 写入，页面只读。
 * 未读取前按关闭处理；服务端健康检查成功后会写入。
 */
interface ServerFeaturesState {
  giteaEnabled: boolean
  setGiteaEnabled: (enabled: boolean) => void
}

export const useServerFeaturesStore = create<ServerFeaturesState>()((set) => ({
  giteaEnabled: false,
  setGiteaEnabled: (giteaEnabled) => set({ giteaEnabled }),
}))

/** 旧 Server 缺字段时按已启用处理，避免升级顺序造成入口消失。 */
export function applyServerHealth(health: { giteaEnabled?: boolean }): void {
  useServerFeaturesStore.getState().setGiteaEnabled(health.giteaEnabled !== false)
}

/** 重新读一次部署能力；失败由调用方决定是否保留旧值。 */
export async function refreshServerFeatures(client: {
  server: { health: () => Promise<ServerHealth> }
}): Promise<void> {
  applyServerHealth(await client.server.health())
}
