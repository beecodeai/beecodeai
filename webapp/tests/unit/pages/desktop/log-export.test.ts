import { describe, expect, it } from 'vitest'
import {
  buildLogExportText,
  formatLogBytes,
  formatLogTimestamp,
  logExportFilename,
} from '@/pages/desktop/log-export'

const now = new Date(2026, 9, 28, 22, 10, 0)

describe('日志导出格式化', () => {
  it('文件名与时间戳用本地时间、ASCII、到秒', () => {
    expect(logExportFilename(now)).toBe('beecodeai-logs-20261028-221000.txt')
    expect(formatLogTimestamp(now)).toBe('2026-10-28 22:10:00')
  })

  it('大小按 B/KB/MB 展示', () => {
    expect(formatLogBytes(512)).toBe('512 B')
    expect(formatLogBytes(2048)).toBe('2.0 KB')
    expect(formatLogBytes(3 * 1024 * 1024)).toBe('3.0 MB')
  })

  it('文件头包含时间、两端版本与日志目录', () => {
    const text = buildLogExportText(
      { dir: 'C:\\Users\\x\\logs', files: [] },
      { desktopBuildId: 'desktop-1', daemonBuildId: 'daemon-1', now },
    )
    expect(text).toContain('艺爪编程日志导出')
    expect(text).toContain('导出时间：2026-10-28 22:10:00')
    expect(text).toContain('桌面版本：desktop-1')
    expect(text).toContain('守护进程版本：daemon-1')
    expect(text).toContain('日志目录：C:\\Users\\x\\logs')
  })

  it('单个文件按段输出，截断时标注完整路径与原始大小', () => {
    const text = buildLogExportText(
      {
        dir: 'C:\\Users\\x\\logs',
        files: [
          { name: 'daemon.log', size: 3 * 1024 * 1024, truncated: true, text: 'tail line\n' },
          { name: 'host.log', size: 12, truncated: false, text: 'host line\n' },
        ],
      },
      { desktopBuildId: 'desktop-1', daemonBuildId: null, now },
    )
    expect(text).toContain('===== daemon.log（3.0 MB）=====')
    expect(text).toContain(
      '[已截断：只保留最后 2.0 MB，完整文件：C:\\Users\\x\\logs\\daemon.log（共 3.0 MB）]',
    )
    expect(text).toContain('tail line')
    expect(text).toContain('===== host.log（12 B）=====')
    expect(text).not.toContain('[已截断：只保留最后 2.0 MB，完整文件：C:\\Users\\x\\logs\\host.log')
    expect(text).toContain('守护进程版本：未知')
  })

  it('非 Windows 目录用 / 拼接', () => {
    const text = buildLogExportText(
      {
        dir: '/home/user/.beecodeai-v6/logs',
        files: [{ name: 'daemon.log', size: 100, truncated: true, text: '' }],
      },
      { now },
    )
    expect(text).toContain('完整文件：/home/user/.beecodeai-v6/logs/daemon.log')
  })
})
