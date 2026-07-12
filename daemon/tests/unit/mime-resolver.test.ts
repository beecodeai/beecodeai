/**
 * mime-resolver 单元测试
 */
import { describe, expect, it } from 'vitest'
import { isTextBuffer, resolveContentType } from '../../src/utils/mime-resolver'

describe('isTextBuffer', () => {
  it('纯 ASCII 文本 → true', () => {
    expect(isTextBuffer(Buffer.from('hello world'))).toBe(true)
  })

  it('UTF-8 中文 → true', () => {
    expect(isTextBuffer(Buffer.from('你好世界'))).toBe(true)
  })

  it('空 buffer → true', () => {
    expect(isTextBuffer(Buffer.alloc(0))).toBe(true)
  })

  it('含 null 字节 → false', () => {
    expect(isTextBuffer(Buffer.from([0x48, 0x65, 0x00, 0x6c, 0x6c, 0x6f]))).toBe(false)
  })

  it('PNG 文件头 → false', () => {
    expect(isTextBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(false)
  })

  it('ZIP 文件头 → true（合法 ASCII，Layer 2 兜底）', () => {
    // PK.. 是合法 UTF-8，文本检测无法排除 → Layer 2 mime-types 会覆盖
    expect(isTextBuffer(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true)
  })

  it('非法单字节 → false', () => {
    expect(isTextBuffer(Buffer.from([0xff]))).toBe(false)
    expect(isTextBuffer(Buffer.from([0xfe]))).toBe(false)
    expect(isTextBuffer(Buffer.from([0xc0]))).toBe(false)
    expect(isTextBuffer(Buffer.from([0x80]))).toBe(false)
  })

  it('ASCII + 非法尾字节 → false', () => {
    expect(isTextBuffer(Buffer.from([0x61, 0x62, 0x63, 0x80]))).toBe(false)
    expect(isTextBuffer(Buffer.from([0x61, 0xc0]))).toBe(false)
    expect(isTextBuffer(Buffer.from([0x61, 0xfe]))).toBe(false)
  })

  it('overlong / surrogate / beyond → false', () => {
    expect(isTextBuffer(Buffer.from([0x61, 0xe0, 0x80]))).toBe(false)
    expect(isTextBuffer(Buffer.from([0x61, 0xf0, 0x80]))).toBe(false)
    expect(isTextBuffer(Buffer.from([0x61, 0xf4, 0x90]))).toBe(false)
    expect(isTextBuffer(Buffer.from([0x61, 0xed, 0xa0]))).toBe(false)
  })

  it('UTF-8 3 字节截断 → true（stream: true 接受不完整尾）', () => {
    const full = Buffer.from('你') // E4 BD A0
    expect(isTextBuffer(full.subarray(0, 1))).toBe(true)
    expect(isTextBuffer(full.subarray(0, 2))).toBe(true)
  })

  it('UTF-8 4 字节截断 → true', () => {
    const full = Buffer.from('😀') // F0 9F 98 80
    for (let i = 1; i < 4; i++) {
      expect(isTextBuffer(full.subarray(0, i))).toBe(true)
    }
  })

  it('512 字节边界截断多字节字符 → text', () => {
    const buf = Buffer.concat([Buffer.alloc(511, 0x41), Buffer.from('你')])
    expect(isTextBuffer(buf.subarray(0, 512))).toBe(true)
    expect(isTextBuffer(buf.subarray(0, 513))).toBe(true)
  })
})

describe('resolveContentType', () => {
  const txtBuf = Buffer.from('text')

  // === Layer 1: Override ===
  it('.ts → text/javascript', () => {
    expect(resolveContentType('file.ts', txtBuf)).toBe('text/javascript; charset=utf-8')
  })

  it('.tsx → text/javascript', () => {
    expect(resolveContentType('file.tsx', txtBuf)).toBe('text/javascript; charset=utf-8')
  })

  it('.py → text/x-python', () => {
    expect(resolveContentType('file.py', txtBuf)).toBe('text/x-python; charset=utf-8')
  })

  // === Layer 2: mime-types 库 ===
  it('.txt → text/plain', () => {
    expect(resolveContentType('file.txt', txtBuf)).toBe('text/plain; charset=utf-8')
  })

  it('.png → image/png（无 charset）', () => {
    expect(resolveContentType('file.png', txtBuf)).toBe('image/png')
  })

  it('.zip → application/zip', () => {
    expect(resolveContentType('file.zip', txtBuf)).toBe('application/zip')
  })

  it('.woff → font/woff', () => {
    expect(resolveContentType('file.woff', txtBuf)).toBe('font/woff')
  })

  it('.docx → office MIME', () => {
    expect(resolveContentType('file.docx', txtBuf)).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    )
  })

  // === Layer 3: 文本检测兜底 ===
  it('.acceptance text → text/plain', () => {
    expect(resolveContentType('file.acceptance', Buffer.from('VAR=value\n'))).toBe(
      'text/plain; charset=utf-8',
    )
  })

  it('.env text → text/plain', () => {
    expect(resolveContentType('file.env', Buffer.from('KEY=val'))).toBe('text/plain; charset=utf-8')
  })

  it('.go text → text/plain', () => {
    expect(resolveContentType('file.go', Buffer.from('package main'))).toBe(
      'text/plain; charset=utf-8',
    )
  })

  it('.vue text → text/plain', () => {
    expect(resolveContentType('file.vue', Buffer.from('<template>'))).toBe(
      'text/plain; charset=utf-8',
    )
  })

  it('unknown ext + binary → application/octet-stream', () => {
    expect(resolveContentType('file.unknownbin', Buffer.from([0x00, 0x01, 0x02]))).toBe(
      'application/octet-stream',
    )
  })

  // === 回归测试 ===
  it.each([
    ['txt', 'text/plain; charset=utf-8'],
    ['md', 'text/markdown; charset=utf-8'],
    ['html', 'text/html; charset=utf-8'],
    ['css', 'text/css; charset=utf-8'],
    ['js', 'text/javascript; charset=utf-8'],
    ['json', 'application/json; charset=utf-8'],
    ['xml', 'application/xml; charset=utf-8'],
    ['csv', 'text/csv; charset=utf-8'],
    ['yaml', 'text/yaml; charset=utf-8'],
    ['yml', 'text/yaml; charset=utf-8'],
    ['log', 'text/plain; charset=utf-8'],
    ['png', 'image/png'],
    ['jpg', 'image/jpeg'],
    ['jpeg', 'image/jpeg'],
    ['gif', 'image/gif'],
    ['webp', 'image/webp'],
    ['svg', 'image/svg+xml'],
    ['pdf', 'application/pdf'],
    ['zip', 'application/zip'],
    ['gz', 'application/gzip'],
    ['tar', 'application/x-tar'],
  ] as const)('.%s → %s', (ext, expected) => {
    expect(resolveContentType(`file.${ext}`, txtBuf)).toBe(expected)
  })
})
