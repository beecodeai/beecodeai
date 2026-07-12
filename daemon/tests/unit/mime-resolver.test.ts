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

  it('采样截断 → text（allowIncompleteTail=true）', () => {
    const y3 = Buffer.from('你') // E4 BD A0
    expect(isTextBuffer(y3.subarray(0, 1), { allowIncompleteTail: true })).toBe(true)
    expect(isTextBuffer(y3.subarray(0, 2), { allowIncompleteTail: true })).toBe(true)

    const y4 = Buffer.from('😀') // F0 9F 98 80
    for (let i = 1; i < 4; i++) {
      expect(isTextBuffer(y4.subarray(0, i), { allowIncompleteTail: true })).toBe(true)
    }

    // 512 字节边界：511 'A' + 3 字节 '你'，512 切在中间
    const buf = Buffer.concat([Buffer.alloc(511, 0x41), Buffer.from('你')])
    expect(isTextBuffer(buf.subarray(0, 512), { allowIncompleteTail: true })).toBe(true)
    expect(isTextBuffer(buf.subarray(0, 513), { allowIncompleteTail: true })).toBe(true)
  })

  it('完整小文件以不完整 UTF-8 结尾 → binary（默认 strict）', () => {
    // 文件本身 ≤ 采样大小，读到的是完整内容，不完整尾 = 损坏/invalid
    expect(isTextBuffer(Buffer.from([0xe4]))).toBe(false)
    expect(isTextBuffer(Buffer.from([0xf0, 0x9f]))).toBe(false)
  })

  it('大文件采样 allowIncompleteTail=true → text，false → binary', () => {
    // 4095 'A' + 3 字节 '你'，4KB 采样切在 '你' 第一个字节后
    const buf = Buffer.concat([Buffer.alloc(4095, 0x41), Buffer.from('你')])
    const sample = buf.subarray(0, 4096) // cuts into '你'
    expect(isTextBuffer(sample, { allowIncompleteTail: true })).toBe(true)
    expect(isTextBuffer(sample, { allowIncompleteTail: false })).toBe(false)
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

  it('allowIncompleteTail=true 通过采样截断，false 则拒绝', () => {
    // 4095 'A' + 3 字节 '你' = 4098，4KB 采样切在第 4097 字节（'你' 第 2 字节）
    const buf = Buffer.concat([Buffer.alloc(4095, 0x41), Buffer.from('你')])
    const sample = buf.subarray(0, 4096)
    expect(resolveContentType('file.acceptance', sample, { allowIncompleteTail: true })).toBe(
      'text/plain; charset=utf-8',
    )
    expect(resolveContentType('file.acceptance', sample, { allowIncompleteTail: false })).toBe(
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
