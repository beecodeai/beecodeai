import { describe, expect, it } from 'vitest'
import { createDiskTag, normalizeDiskName } from '../../src/credential-file-name.js'

describe('normalizeDiskName', () => {
  it('随机段插在后缀前，复合后缀保留', () => {
    expect(normalizeDiskName('db-backup.tar.gz', 'k3f9a')).toBe('db-backup-k3f9a.tar.gz')
    expect(normalizeDiskName('报表 2026.xlsx', 'k3f9a')).toBe('报表-2026-k3f9a.xlsx')
    expect(normalizeDiskName('Makefile', 'k3f9a')).toBe('makefile-k3f9a')
  })

  it('点文件整个作为后缀，随机段在前且不留前导连字符', () => {
    expect(normalizeDiskName('.env', 'k3f9a')).toBe('k3f9a.env')
    expect(normalizeDiskName('.env.local', 'k3f9a')).toBe('k3f9a.env.local')
  })

  it('沿用 normalizeFileName 的规范化：小写、非法字符折叠、Windows 保留名', () => {
    expect(normalizeDiskName('Secret.ENV', 'k3f9a')).toBe('secret-k3f9a.env')
    expect(normalizeDiskName('con.txt', 'k3f9a')).toBe('f-con-k3f9a.txt')
    expect(normalizeDiskName('a  b@c?.txt', 'k3f9a')).toBe('a-b-c-k3f9a.txt')
  })

  it('整名不超过 255 字节（给随机段留出位置后再截断）', () => {
    const name = normalizeDiskName(`${'a'.repeat(300)}.tar.gz`, 'k3f9a')
    expect(Buffer.byteLength(name, 'utf8')).toBeLessThanOrEqual(255)
    expect(name.endsWith('-k3f9a.tar.gz')).toBe(true)

    const dotfile = normalizeDiskName(`.${'a'.repeat(300)}`, 'k3f9a')
    expect(Buffer.byteLength(dotfile, 'utf8')).toBeLessThanOrEqual(255)
    expect(dotfile.startsWith('k3f9a.')).toBe(true)
  })

  it('随机段必须是 base36，防止调用方注入路径字符', () => {
    expect(() => normalizeDiskName('a.txt', '../x')).toThrow()
    expect(() => normalizeDiskName('a.txt', 'k3f9')).toThrow()
    expect(() => normalizeDiskName('a.txt', 'k3f9a')).not.toThrow()
  })
})

describe('createDiskTag', () => {
  it('默认 5 位 base36', () => {
    const tag = createDiskTag()
    expect(tag).toMatch(/^[a-z0-9]{5}$/)
    expect(createDiskTag(8)).toMatch(/^[a-z0-9]{8}$/)
  })
})
