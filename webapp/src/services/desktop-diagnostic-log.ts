/**
 * 桌面 App 的「本机日志」来源：Tauri 命令读桌面端 / 接入器 / 安装日志、Docker 容器与 Linux journald。
 *
 * 与 Android 的 LocalRuntime 插件同一套段契约（LocalLogSegment / LocalLogPreviewSegment），
 * 页面按同一份逻辑做汇总、预览与导出；差异只在读取通道和导出形态（桌面是单个 txt）。
 */

import type { LocalLogPreviewSegment, LocalLogSegment } from '@/services/local-runtime'
import { tauriInvoke } from '@/services/tauri-invoke'
import { isTauri } from '@/utils/platform'

export interface DesktopLogSnapshot {
  segments: LocalLogSegment[]
  /** 没装的来源与原因（本机服务端未安装 / 容器不存在 / WSL 停止）。 */
  notes: string[]
}

export interface DesktopLogPreviewSnapshot {
  segments: LocalLogPreviewSegment[]
  notes: string[]
}

export interface DesktopExportedLog {
  filename: string
  path: string
}

/** 当前是否在 Tauri 桌面壳里；只有它才有本机日志。 */
export function hasDesktopLocalLogs(): boolean {
  return isTauri()
}

/** 进页面只取元信息，不搬正文。 */
export function readDesktopLogs(): Promise<DesktopLogSnapshot> {
  return tauriInvoke<DesktopLogSnapshot>('read_diagnostic_logs')
}

/** 预览：每段最近 50 行；omitted 由 Rust 给出，页面不按行数反推。 */
export function readDesktopLogPreview(): Promise<DesktopLogPreviewSnapshot> {
  return tauriInvoke<DesktopLogPreviewSnapshot>('read_diagnostic_log_preview')
}

/** 组装「客户端 + 本机日志」并走保存对话框；用户取消返回 null。 */
export function exportDesktopLogArchive(options: {
  clientText: string
  filename: string
}): Promise<DesktopExportedLog | null> {
  return tauriInvoke<DesktopExportedLog | null>('export_diagnostic_log', {
    clientText: options.clientText,
    filename: options.filename,
  })
}
