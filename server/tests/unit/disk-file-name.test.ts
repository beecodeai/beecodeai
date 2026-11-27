import { describe, expect, it } from 'vitest'
import { createDiskTag, normalizeDiskName } from '../../src/credential-file-name.js'

const tag = 'k3f9a2m1'

describe('normalizeDiskName', () => {
  it('随机段插在后缀前，复合后缀保留', () => {
    expect(normalizeDiskName('db-backup.tar.gz', tag)).toBe(`db-backup-${tag}.tar.gz`)
    expect(normalizeDiskName('报表 2026.xlsx', tag)).toBe(`报表-2026-${tag}.xlsx`)
    expect(normalizeDiskName('Makefile', tag)).toBe(`makefile-${tag}`)
  })

  it('点文件整个作为后缀，随机段在前且不留前导连字符', () => {
    expect(normalizeDiskName('.env', tag)).toBe(`${tag}.env`)
    expect(normalizeDiskName('.env.local', tag)).toBe(`${tag}.env.local`)
  })

  it('沿用 normalizeFileName 的规范化：小写、非法字符折叠、Windows 保留名', () => {
    expect(normalizeDiskName('Secret.ENV', tag)).toBe(`secret-${tag}.env`)
    expect(normalizeDiskName('con.txt', tag)).toBe(`f-con-${tag}.txt`)
    expect(normalizeDiskName('a  b@c?.txt', tag)).toBe(`a-b-c-${tag}.txt`)
  })

  it('空名/纯符号名兜底为 workfile', () => {
    expect(normalizeDiskName('', tag)).toBe(`workfile-${tag}`)
    expect(normalizeDiskName('!!!', tag)).toBe(`workfile-${tag}`)
    expect(normalizeDiskName('!!!.txt', tag)).toBe(`workfile-${tag}.txt`)
  })

  it('整名不超过 255 字节（给随机段留出位置后再截断）', () => {
    const name = normalizeDiskName(`${'a'.repeat(300)}.tar.gz`, tag)
    expect(Buffer.byteLength(name, 'utf8')).toBeLessThanOrEqual(255)
    expect(name.endsWith(`-${tag}.tar.gz`)).toBe(true)

    // 超长点文件的后缀超过 temporaryFileSuffix 的 33 字节上限，按主体截断处理；
    // 无论哪种形态，随机段都在、整名不超过 255 字节。
    const dotfile = normalizeDiskName(`.${'a'.repeat(300)}`, tag)
    expect(Buffer.byteLength(dotfile, 'utf8')).toBeLessThanOrEqual(255)
    expect(dotfile).toContain(tag)
  })

  it('随机段必须是 8 位 base36，防止调用方注入路径字符', () => {
    expect(() => normalizeDiskName('a.txt', '../x')).toThrow()
    expect(() => normalizeDiskName('a.txt', 'k3f9a')).toThrow()
    expect(() => normalizeDiskName('a.txt', tag)).not.toThrow()
  })
})

describe('createDiskTag', () => {
  it('默认 8 位 base36', () => {
    expect(createDiskTag()).toMatch(/^[a-z0-9]{8}$/)
    expect(createDiskTag(12)).toMatch(/^[a-z0-9]{12}$/)
  })
})
