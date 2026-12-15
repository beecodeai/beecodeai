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

  it('POSIX 用捕获的登录环境：产品目录前置、捕获顺序保持、去重', () => {
    // 构造一份「登录环境里已经有厂商目录」的 PATH：CI 矩阵就靠这条规则看到
    // ~/.kimi-code/bin 这类目录。断言只用构造值，不读宿主实际装了什么。
    const productBin = join(homedir(), '.local', 'bin')
    const vendorBin = join(homedir(), '.kimi-code', 'bin')
    const captured = [vendorBin, '/opt/tool/bin', '/usr/bin', productBin].join(':')

    const merged = mergeProductPath({ PATH: captured }, 'linux')
    const parts = merged.PATH!.split(':')

    // 产品目录在最前，且只出现一次
    expect(parts[0]).toBe(productBin)
    expect(parts.filter((part) => part === productBin)).toHaveLength(1)
    // 捕获顺序保持：厂商目录仍在 /usr/bin 之前
    expect(parts.indexOf(vendorBin)).toBeLessThan(parts.indexOf('/usr/bin'))
    expect(parts.indexOf('/opt/tool/bin')).toBeLessThan(parts.indexOf('/usr/bin'))
    // 系统目录兜底不重复
    expect(parts.filter((part) => part === '/usr/bin')).toHaveLength(1)
  })
})
