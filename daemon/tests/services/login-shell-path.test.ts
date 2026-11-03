import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { mergeProductPath } from '../../src/services/login-shell'

const sep = ';'

describe('mergeProductPath — Windows 已知引擎目录', () => {
  it('产品目录在前，已知引擎目录在进程 PATH 之前，且去重', () => {
    const home = homedir()
    const kimi = join(home, '.kimi-code', 'bin')
    const existing = ['C:\\Windows\\system32', kimi]

    const merged = mergeProductPath({ PATH: existing.join(sep) }, 'win32')
    const parts = merged.PATH!.split(sep)

    // 产品目录在最前
    expect(parts[0]).toBe(join(home, '.local'))
    // 已知目录存在且只出现一次
    expect(parts.filter((part) => part === kimi)).toHaveLength(1)
    // 进程 PATH 里的条目仍在
    expect(parts).toContain('C:\\Windows\\system32')
    // 已知目录排在进程 PATH 条目之前
    expect(parts.indexOf(kimi)).toBeLessThan(parts.indexOf('C:\\Windows\\system32'))
  })

  it('POSIX 不追加 Windows 引擎目录', () => {
    const merged = mergeProductPath({ PATH: '/usr/bin' }, 'linux')

    // 产品目录仍在最前，进程 PATH 条目保留
    expect(merged.PATH!.startsWith(join(homedir(), '.local', 'bin'))).toBe(true)
    expect(merged.PATH!.split(':')).toContain('/usr/bin')
    // 不混入 Windows 的引擎目录
    expect(merged.PATH).not.toContain('.kimi-code')
    expect(merged.PATH).not.toContain('.mimocode')
  })
})
