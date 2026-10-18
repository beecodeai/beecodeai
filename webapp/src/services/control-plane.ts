import { tauriInvoke } from '@/services/tauri-invoke'

/** Tauri gui/mod.rs 的 UiStatus 序列化结果（字段名保持 Rust snake_case）。 */
export interface ControlPlaneStatus {
  configured: boolean
  server_url: string | null
  computer_id: number | null
  output: string
  register_state: string | null
  startup_error: string | null
}

/** 控制面「本机」与 Tauri 命令的唯一封装；命令清单见 gui/mod.rs。 */
export const controlPlane = {
  status: () => tauriInvoke<ControlPlaneStatus>('status'),
  saveConfig: (daemonInstallConfig: string) =>
    tauriInvoke<string>('save_config', { daemonInstallConfig }),
  startDaemon: () => tauriInvoke<string>('start_daemon'),
  stopDaemon: () => tauriInvoke<string>('stop_daemon'),
  restartDaemon: () => tauriInvoke<string>('restart_daemon'),
  quitDaemon: () => tauriInvoke<void>('quit_daemon'),
}
