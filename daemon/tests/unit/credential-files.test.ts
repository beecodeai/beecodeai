/**
 * credential-files 校验工具测试
 *
 * 覆盖：文件名校验、单文件内容校验（utf8/base64）、env_text 上限、快照级校验（数量/重复名）。
 * 所有用例使用纯 fixture，不包含真实 secret。
 */
import { describe, expect, it } from 'vitest'
import {
  decodeBase64Strict,
  MAX_CREDENTIAL_ENV_TEXT_BYTES,
  MAX_CREDENTIAL_FILE_BYTES,
  MAX_CREDENTIAL_FILES,
  validateCredentialEnvText,
  validateCredentialFile,
  validateCredentialFilename,
  validateCredentialFiles,
} from '../../src/utils/credential-files'

describe('validateCredentialFilename', () => {
  it('接受合法安全文件名', () => {
    for (const name of [
      'a',
      'service-account.json',
      'ca.pem',
      'client.key',
      'a.b-c_d',
      'X1',
      'a'.repeat(128),
    ]) {
      expect(validateCredentialFilename(name), name).toBeNull()
    }
  })

  it('拒绝空字符串', () => {
    expect(validateCredentialFilename('')).not.toBeNull()
  })

  it('拒绝单独的点、双点', () => {
    expect(validateCredentialFilename('.')).not.toBeNull()
    expect(validateCredentialFilename('..')).not.toBeNull()
  })

  it('拒绝以点、连字符、下划线、空格开头的隐藏/特殊名', () => {
    expect(validateCredentialFilename('.env')).not.toBeNull()
    expect(validateCredentialFilename('-x')).not.toBeNull()
    expect(validateCredentialFilename('_x')).not.toBeNull()
    expect(validateCredentialFilename(' x')).not.toBeNull()
  })

  it('拒绝路径分隔符与穿越', () => {
    expect(validateCredentialFilename('a/b')).not.toBeNull()
    expect(validateCredentialFilename('a\\b')).not.toBeNull()
    expect(validateCredentialFilename('../x')).not.toBeNull()
    expect(validateCredentialFilename('a/../../x')).not.toBeNull()
  })

  it('拒绝超过 128 字符的文件名', () => {
    expect(validateCredentialFilename('a'.repeat(129))).not.toBeNull()
  })

  it('拒绝控制字符、空白与非 ASCII 字符', () => {
    expect(validateCredentialFilename('a\nb')).not.toBeNull()
    expect(validateCredentialFilename('a b')).not.toBeNull()
    expect(validateCredentialFilename('配置.json')).not.toBeNull()
  })
})

describe('validateCredentialFile', () => {
  it('utf8 文本返回 sizeBytes（UTF-8 字节数）', () => {
    const r = validateCredentialFile({
      name: 'sa.json',
      content: '{"a":1}',
      contentEncoding: 'utf8',
    })
    expect(r).toEqual({ ok: true, sizeBytes: Buffer.byteLength('{"a":1}', 'utf8') })
  })

  it('utf8 中文按字节计数', () => {
    const content = '中文内容'
    const r = validateCredentialFile({ name: 't.txt', content, contentEncoding: 'utf8' })
    expect(r).toEqual({ ok: true, sizeBytes: Buffer.byteLength(content, 'utf8') })
  })

  it('utf8 空文件合法', () => {
    const r = validateCredentialFile({ name: 'empty', content: '', contentEncoding: 'utf8' })
    expect(r).toEqual({ ok: true, sizeBytes: 0 })
  })

  it('utf8 超过 100 KiB 拒绝', () => {
    const big = 'x'.repeat(MAX_CREDENTIAL_FILE_BYTES + 1)
    const r = validateCredentialFile({ name: 'big.txt', content: big, contentEncoding: 'utf8' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('big.txt')
  })

  it('utf8 恰好 100 KiB 通过', () => {
    const ok = 'x'.repeat(MAX_CREDENTIAL_FILE_BYTES)
    const r = validateCredentialFile({ name: 'ok.txt', content: ok, contentEncoding: 'utf8' })
    expect(r.ok).toBe(true)
  })

  it('base64 标准内容按解码后字节返回 sizeBytes', () => {
    const b64 = Buffer.from('hello 世界', 'utf8').toString('base64')
    const r = validateCredentialFile({ name: 'bin', content: b64, contentEncoding: 'base64' })
    expect(r).toEqual({
      ok: true,
      sizeBytes: Buffer.byteLength('hello 世界', 'utf8'),
    })
  })

  it('base64 空串是合法空文件', () => {
    const r = validateCredentialFile({ name: 'empty', content: '', contentEncoding: 'base64' })
    expect(r).toEqual({ ok: true, sizeBytes: 0 })
  })

  it('base64 含空白被拒绝（后端不修改）', () => {
    const b64 = Buffer.from('abc').toString('base64')
    const spaced = `${b64.slice(0, 2)} \n${b64.slice(2)}`
    const r = validateCredentialFile({ name: 'bin', content: spaced, contentEncoding: 'base64' })
    expect(r.ok).toBe(false)
  })

  it('base64url 字符被拒绝', () => {
    const b64 = Buffer.from([0x30, 0xff, 0xfe]).toString('base64')
    const url = b64.replace(/\+/g, '-').replace(/\//g, '_')
    const r = validateCredentialFile({ name: 'bin', content: url, contentEncoding: 'base64' })
    expect(r.ok).toBe(false)
  })

  it('base64 错误 padding 与非法字符被拒绝', () => {
    for (const bad of ['MII===', 'MII!', '=MII']) {
      const r = validateCredentialFile({ name: 'bin', content: bad, contentEncoding: 'base64' })
      expect(r.ok, bad).toBe(false)
    }
  })

  it('base64 解码后超过 100 KiB 拒绝', () => {
    const big = Buffer.alloc(MAX_CREDENTIAL_FILE_BYTES + 1, 0x61).toString('base64')
    const r = validateCredentialFile({ name: 'big.bin', content: big, contentEncoding: 'base64' })
    expect(r.ok).toBe(false)
  })

  it('base64 解码后恰好 100 KiB 通过', () => {
    const ok = Buffer.alloc(MAX_CREDENTIAL_FILE_BYTES, 0x61).toString('base64')
    const r = validateCredentialFile({ name: 'ok.bin', content: ok, contentEncoding: 'base64' })
    expect(r.ok).toBe(true)
  })

  it('拒绝非法 content_encoding', () => {
    const r = validateCredentialFile({
      name: 'x',
      content: 'x',
      contentEncoding: 'hex' as never,
    })
    expect(r.ok).toBe(false)
  })
})

describe('decodeBase64Strict', () => {
  it('标准 base64 解码返回原始字节', () => {
    const bytes = Buffer.from([0x30, 0xff, 0xfe, 0x00])
    const b64 = bytes.toString('base64')
    const out = decodeBase64Strict(b64)
    expect(out).not.toBeNull()
    expect(Buffer.compare(out!, bytes)).toBe(0)
  })

  it('空串返回空 Buffer', () => {
    const out = decodeBase64Strict('')
    expect(out).not.toBeNull()
    expect(out!.length).toBe(0)
  })

  it('非规范 base64 返回 null', () => {
    for (const bad of ['MII K', 'MII-', 'MII===', 'MII!']) {
      expect(decodeBase64Strict(bad), bad).toBeNull()
    }
  })
})

describe('validateCredentialEnvText', () => {
  it('空 env_text 通过', () => {
    expect(validateCredentialEnvText('')).toEqual({ ok: true, sizeBytes: 0 })
  })

  it('普通 env 文本通过', () => {
    const env = 'API_KEY=abc\nAPI_ENDPOINT=http://x'
    expect(validateCredentialEnvText(env)).toEqual({
      ok: true,
      sizeBytes: Buffer.byteLength(env, 'utf8'),
    })
  })

  it('超过 100 KiB 拒绝', () => {
    const big = 'A='.concat('x'.repeat(MAX_CREDENTIAL_ENV_TEXT_BYTES))
    const r = validateCredentialEnvText(big)
    expect(r.ok).toBe(false)
  })

  it('恰好 100 KiB 通过', () => {
    const ok = 'A='.concat('x'.repeat(MAX_CREDENTIAL_ENV_TEXT_BYTES - 2))
    expect(validateCredentialEnvText(ok).ok).toBe(true)
  })
})

describe('validateCredentialFiles', () => {
  it('空快照通过', () => {
    expect(validateCredentialFiles([]).ok).toBe(true)
  })

  it('校验重复文件名', () => {
    const r = validateCredentialFiles([
      { name: 'a.json', content: '1', contentEncoding: 'utf8' },
      { name: 'a.json', content: '2', contentEncoding: 'utf8' },
    ])
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('重复')
  })

  it('拒绝超过 32 个文件', () => {
    const files = Array.from({ length: MAX_CREDENTIAL_FILES + 1 }, (_, i) => ({
      name: `f${i}.txt`,
      content: 'x',
      contentEncoding: 'utf8' as const,
    }))
    const r = validateCredentialFiles(files)
    expect(r.ok).toBe(false)
  })

  it('恰好 32 个文件通过', () => {
    const files = Array.from({ length: MAX_CREDENTIAL_FILES }, (_, i) => ({
      name: `f${i}.txt`,
      content: 'x',
      contentEncoding: 'utf8' as const,
    }))
    const r = validateCredentialFiles(files)
    expect(r.ok).toBe(true)
  })

  it('任一文件非法则整体失败', () => {
    const files = [
      { name: 'ok.txt', content: 'x', contentEncoding: 'utf8' as const },
      { name: '../bad', content: 'x', contentEncoding: 'utf8' as const },
    ]
    const r = validateCredentialFiles(files)
    expect(r.ok).toBe(false)
  })

  it('返回每项 sizeBytes 列表', () => {
    const r = validateCredentialFiles([
      { name: 'a.txt', content: 'abc', contentEncoding: 'utf8' },
      { name: 'b.bin', content: Buffer.from('xy').toString('base64'), contentEncoding: 'base64' },
    ])
    expect(r).toEqual({ ok: true, sizeBytesList: [3, 2] })
  })
})
