import { isTauri } from '@/utils/platform'

/** 桌面 IPC 唯一入口：非桌面直接抛错；@tauri-apps/api 只在桌面分支动态加载。 */
export async function tauriInvoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) throw new Error('该能力仅在桌面端可用')
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<T>(command, args)
}
