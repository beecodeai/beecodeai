/**
 * 前端 credential 文件编码/校验工具测试
 *
 * 覆盖：bytes↔base64、UTF-8 严格解码、Base64 空白归一化、内容字节估算、文件名校验。
 */
import { describe, expect, it } from 'vitest'
import {
  base64ToBytes,
  buildFilesPayload,
  bytesToBase64,
  estimateContentBytes,
  MAX_CREDENTIAL_FILE_BYTES,
  MAX_CREDENTIAL_FILES,
  normalizeBase64,
  tryDecodeUtf8,
  validateCredentialFilename,
  validateFilesForSubmit,
} from '../../../src/utils/credential-files'

describe('bytesToBase64 / base64ToBytes', () => {
  it('round-trip 保持原始字节', () => {
    const bytes = new Uint8Array([0x30, 0xff, 0xfe, 0x00, 0x7f])
    const b64 = bytesToBase64(bytes)
    expect(base64ToBytes(b64)).toEqual(bytes)
  })

  it('空 bytes → 空 base64', () => {
    expect(bytesToBase64(new Uint8Array(0))).toBe('')
  })

  it('中文 UTF-8 bytes 编码为规范 base64', () => {
    const bytes = new TextEncoder().encode('你好')
    expect(bytesToBase64(bytes)).toBe(Buffer.from('你好', 'utf8').toString('base64'))
  })
})

describe('tryDecodeUtf8', () => {
  it('合法 UTF-8 返回文本', () => {
    const bytes = new TextEncoder().encode('{"a":1}\n配置')
    expect(tryDecodeUtf8(bytes)).toBe('{"a":1}\n配置')
  })

  it('非法 UTF-8 返回 null（不替换字符）', () => {
    const bad = new Uint8Array([0xff, 0xfe, 0x80])
    expect(tryDecodeUtf8(bad)).toBeNull()
  })

  it('空 bytes 返回空串', () => {
    expect(tryDecodeUtf8(new Uint8Array(0))).toBe('')
  })
})

describe('normalizeBase64', () => {
  it('删除所有空白与换行', () => {
    expect(normalizeBase64('MII K\nAQID\t==')).toBe('MIIKAQID==')
  })
})

describe('estimateContentBytes', () => {
  it('utf8 按 UTF-8 字节计算', () => {
    expect(estimateContentBytes('utf8', '中文abc')).toBe(9)
  })

  it('base64 按解码后字节计算', () => {
    const text = 'hello 世界' // 5 + 1 + 3 + 3 = 12 bytes
    const b64 = Buffer.from(text, 'utf8').toString('base64')
    expect(estimateContentBytes('base64', b64)).toBe(Buffer.byteLength(text, 'utf8'))
  })

  it('base64 含空白时先归一化再估算', () => {
    const b64 = Buffer.from('abc', 'utf8').toString('base64')
    const spaced = `${b64.slice(0, 2)}\n${b64.slice(2)}`
    expect(estimateContentBytes('base64', spaced)).toBe(3)
  })

  it('base64 空串为 0 字节', () => {
    expect(estimateContentBytes('base64', '')).toBe(0)
  })
})

describe('validateCredentialFilename', () => {
  it('接受合法文件名', () => {
    for (const name of ['a', 'sa.json', 'ca.pem', 'client.key', 'a.b-c_d']) {
      expect(validateCredentialFilename(name), name).toBeNull()
    }
  })

  it('拒绝非法文件名', () => {
    for (const name of ['', '.', '..', 'a/b', 'a\\b', '.env', 'x y', '配置.json']) {
      expect(validateCredentialFilename(name), name).not.toBeNull()
    }
  })
})

describe('buildFilesPayload', () => {
  it('utf8 内容原样提交', () => {
    const payload = buildFilesPayload([{ name: 'a.txt', content: 'abc', contentEncoding: 'utf8' }])
    expect(payload).toEqual([{ name: 'a.txt', content: 'abc', content_encoding: 'utf8' }])
  })

  it('base64 内容提交前归一化空白', () => {
    const payload = buildFilesPayload([
      { name: 'b.bin', content: 'MII\nK ', contentEncoding: 'base64' },
    ])
    expect(payload[0].content).toBe('MIIK')
  })
})

describe('validateFilesForSubmit', () => {
  it('空列表通过', () => {
    expect(validateFilesForSubmit([])).toBeNull()
  })

  it('超过 32 个文件拒绝', () => {
    const files = Array.from({ length: MAX_CREDENTIAL_FILES + 1 }, (_, i) => ({
      name: `f${i}.txt`,
      content: 'x',
      contentEncoding: 'utf8' as const,
    }))
    expect(validateFilesForSubmit(files)).not.toBeNull()
  })

  it('文件名非法拒绝', () => {
    expect(
      validateFilesForSubmit([{ name: '../x', content: '1', contentEncoding: 'utf8' }]),
    ).not.toBeNull()
  })

  it('重复文件名拒绝', () => {
    expect(
      validateFilesForSubmit([
        { name: 'a.txt', content: '1', contentEncoding: 'utf8' },
        { name: 'a.txt', content: '2', contentEncoding: 'utf8' },
      ]),
    ).not.toBeNull()
  })

  it('单文件超过 100 KiB 拒绝', () => {
    const big = 'x'.repeat(MAX_CREDENTIAL_FILE_BYTES + 1)
    expect(
      validateFilesForSubmit([{ name: 'big.txt', content: big, contentEncoding: 'utf8' }]),
    ).not.toBeNull()
  })

  it('合法快照通过', () => {
    expect(
      validateFilesForSubmit([
        { name: 'a.json', content: '{"a":1}', contentEncoding: 'utf8' },
        { name: 'b.pem', content: 'MIIK', contentEncoding: 'base64' },
      ]),
    ).toBeNull()
  })
})

describe('大小常量', () => {
  it('100 KiB 上限', () => {
    expect(MAX_CREDENTIAL_FILE_BYTES).toBe(100 * 1024)
  })
})
