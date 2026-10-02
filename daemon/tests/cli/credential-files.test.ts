/**
 * CLI credential 文件辅助函数测试
 *
 * 覆盖：从本地文件加载（utf8/base64 判断、大小校验，文件名交给 Server 规范化）。
 * 使用纯 fixture 文件，不包含真实 secret。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadCredentialFile } from '../../src/cli/credential-files'

describe('loadCredentialFile', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-cli-'))
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('UTF-8 文本文件加载为 utf8 模式', () => {
    const p = join(tmpDir, 'sa.json')
    writeFileSync(p, '{"a":1}', 'utf8')
    const r = loadCredentialFile(p)
    expect(r).toEqual({ name: 'sa.json', content: '{"a":1}', contentEncoding: 'utf8' })
  })

  it('二进制文件加载为 base64 模式且内容为原始字节的规范 base64', () => {
    const bytes = Buffer.from([0x30, 0xff, 0xfe, 0x00])
    const p = join(tmpDir, 'client.p12')
    writeFileSync(p, bytes)
    const r = loadCredentialFile(p)
    expect(r).toEqual({
      name: 'client.p12',
      content: bytes.toString('base64'),
      contentEncoding: 'base64',
    })
  })

  it('空文件加载为空 utf8 文本', () => {
    const p = join(tmpDir, 'empty.txt')
    writeFileSync(p, '')
    const r = loadCredentialFile(p)
    expect(r).toEqual({ name: 'empty.txt', content: '', contentEncoding: 'utf8' })
  })

  it('文件名不含路径分隔符（basename）', () => {
    const p = join(tmpDir, 'sub', 'key.pem')
    mkdirSync(join(tmpDir, 'sub'))
    writeFileSync(p, '-----BEGIN')
    expect(loadCredentialFile(p).name).toBe('key.pem')
  })

  it('超过 100 KiB 的文件拒绝', () => {
    const p = join(tmpDir, 'big.txt')
    writeFileSync(p, Buffer.alloc(100 * 1024 + 1, 0x61))
    expect(() => loadCredentialFile(p)).toThrow()
  })

  it('不存在的文件抛错', () => {
    expect(() => loadCredentialFile(join(tmpDir, 'nope.txt'))).toThrow()
  })
})
