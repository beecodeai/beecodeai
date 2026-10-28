import type { LogExport } from '@/services/control-plane'

/** 日志导出：单文件上限（与 Rust 侧读盘上限一致，只用于界面说明）。 */
export const LOG_TAIL_CAP_BYTES = 2 * 1024 * 1024

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** 导出时间：本地时区，到秒。 */
export function formatLogTimestamp(date: Date): string {
  return (
    date.getFullYear() +
    '-' +
    pad2(date.getMonth() + 1) +
    '-' +
    pad2(date.getDate()) +
    ' ' +
    pad2(date.getHours()) +
    ':' +
    pad2(date.getMinutes()) +
    ':' +
    pad2(date.getSeconds())
  )
}

/** 默认文件名：ASCII，时间戳到秒，避免多次导出互相覆盖。 */
export function logExportFilename(date: Date): string {
  return (
    'beecodeai-logs-' +
    date.getFullYear() +
    pad2(date.getMonth() + 1) +
    pad2(date.getDate()) +
    '-' +
    pad2(date.getHours()) +
    pad2(date.getMinutes()) +
    pad2(date.getSeconds()) +
    '.txt'
  )
}

/** 人类可读大小：B / KB / MB，一位小数。 */
export function formatLogBytes(bytes: number): string {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
}

export interface LogExportHeader {
  desktopBuildId?: string | null
  daemonBuildId?: string | null
  now: Date
}

/**
 * 组装导出的 txt：文件头（时间/两端版本/日志目录）+ 每个文件一段。
 * 截断标注按 Rust 侧返回的 truncated + size 生成，路径与大小都写全，便于支持人员核对。
 */
export function buildLogExportText(exported: LogExport, header: LogExportHeader): string {
  const lines = [
    '艺爪编程日志导出',
    '导出时间：' + formatLogTimestamp(header.now),
    '桌面版本：' + (header.desktopBuildId || '开发构建'),
    '守护进程版本：' + (header.daemonBuildId || '未知'),
    '日志目录：' + exported.dir,
    '',
  ]
  for (const file of exported.files) {
    lines.push('===== ' + file.name + '（' + formatLogBytes(file.size) + '）=====')
    if (file.truncated) {
      lines.push(
        '[已截断：只保留最后 ' +
          formatLogBytes(LOG_TAIL_CAP_BYTES) +
          '，完整文件：' +
          exported.dir +
          separator(exported.dir) +
          file.name +
          '（共 ' +
          formatLogBytes(file.size) +
          '）]',
      )
    }
    lines.push(file.text)
    if (!file.text.endsWith('\n')) lines.push('')
  }
  return lines.join('\n')
}

function separator(dir: string): string {
  return dir.includes('\\') ? '\\' : '/'
}
