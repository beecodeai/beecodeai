import { isTauri } from '@/utils/platform'

/** Tauri gui/mod.rs 的 UiStatus 序列化结果（字段名保持 Rust snake_case）。 */
export interface ControlPlaneStatus {
  configured: boolean
  server_url: string | null
  computer_id: number | null
  output: string
  register_state: string | null
  startup_error: string | null
}

async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) throw new Error('控制面仅在桌面端可用')
  // 动态加载：非桌面分支不会执行，@tauri-apps/api 只进桌面代码分割 chunk。
  const { invoke: tauriInvoke } = await import('@tauri-apps/api/core')
  return tauriInvoke<T>(command, args)
}

/** 控制面「本机」与 Tauri 命令的唯一封装；命令清单见 gui/mod.rs。 */
export const controlPlane = {
  status: () => invoke<ControlPlaneStatus>('status'),
  saveConfig: (daemonInstallConfig: string) =>
    invoke<string>('save_config', { daemonInstallConfig }),
  startDaemon: () => invoke<string>('start_daemon'),
  stopDaemon: () => invoke<string>('stop_daemon'),
  restartDaemon: () => invoke<string>('restart_daemon'),
  quitDaemon: () => invoke<void>('quit_daemon'),
}
