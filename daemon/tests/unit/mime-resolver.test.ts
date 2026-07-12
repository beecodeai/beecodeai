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

  it('GBK 中文 → true（编码无关，只判 null）', () => {
    // GBK 编码的"你好"
    const gbk = Buffer.from([0xc4, 0xe3, 0xba, 0xc3])
    expect(isTextBuffer(gbk)).toBe(true)
  })

  it('Latin-1 → true', () => {
    expect(isTextBuffer(Buffer.from([0xe9, 0xe8, 0xed]))).toBe(true)
  })

  it('空 buffer → true', () => {
    expect(isTextBuffer(Buffer.alloc(0))).toBe(true)
  })

  it('含 null 字节 → false', () => {
    expect(isTextBuffer(Buffer.from([0x48, 0x65, 0x00, 0x6c, 0x6c, 0x6f]))).toBe(false)
    expect(isTextBuffer(Buffer.from([0x00]))).toBe(false)
  })

  it('PNG 文件头 → true（无 null，由 Layer 2 mime-types 覆盖）', () => {
    // PNG 头不含 null 字节，text 检测通过，但 .png 由 mime-types 识别为 image/png
    expect(isTextBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true)
  })

  it('GZ 文件头 → false（含 0x00）', () => {
    // GZ magic: 1F 8B 08 00 ...
    expect(isTextBuffer(Buffer.from([0x1f, 0x8b, 0x08, 0x00]))).toBe(false)
  })

  it('ZIP 文件头 → true（无 null，由 Layer 2 兜底）', () => {
    expect(isTextBuffer(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true)
  })

  it('任意非法字节只要无 null → true', () => {
    // 0xFF 不是合法 UTF-8，但不含 null → 文本检测通过
    // 浏览器会用 replacement character 渲染，用户能看到内容
    expect(isTextBuffer(Buffer.from([0x61, 0x62, 0xff, 0xfe]))).toBe(true)
  })

  it('4KB 全 A → true', () => {
    expect(isTextBuffer(Buffer.alloc(4096, 0x41))).toBe(true)
  })

  it('4KB 末尾含 null → false', () => {
    const buf = Buffer.concat([Buffer.alloc(4095, 0x41), Buffer.from([0x00])])
    expect(isTextBuffer(buf)).toBe(false)
  })
})

describe('resolveContentType', () => {
  const txtBuf = Buffer.from('text')

  // === Layer 1: Override ===
  it('.ts → text/javascript', () => {
    expect(resolveContentType('file.ts', txtBuf)).toBe('text/javascript; charset=utf-8')
  })

  it('.py → text/x-python', () => {
    expect(resolveContentType('file.py', txtBuf)).toBe('text/x-python; charset=utf-8')
  })

  // === Layer 2: mime-types 库 ===
  it('.txt → text/plain', () => {
    expect(resolveContentType('file.txt', txtBuf)).toBe('text/plain; charset=utf-8')
  })

  it('.png → image/png', () => {
    expect(resolveContentType('file.png', txtBuf)).toBe('image/png')
  })

  it('.zip → application/zip', () => {
    expect(resolveContentType('file.zip', txtBuf)).toBe('application/zip')
  })

  it('.docx → office MIME（mime-types 防止被误判为 text）', () => {
    expect(resolveContentType('file.docx', txtBuf)).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    )
  })

  // === Layer 3: null 字节检测兜底 ===
  it('.acceptance text → text/plain', () => {
    expect(resolveContentType('file.acceptance', Buffer.from('VAR=value\n'))).toBe(
      'text/plain; charset=utf-8',
    )
  })

  it('.go source → text/plain', () => {
    expect(resolveContentType('file.go', Buffer.from('package main'))).toBe(
      'text/plain; charset=utf-8',
    )
  })

  it('.vue template → text/plain', () => {
    expect(resolveContentType('file.vue', Buffer.from('<template>'))).toBe(
      'text/plain; charset=utf-8',
    )
  })

  it('unknown ext + binary（含 null）→ application/octet-stream', () => {
    expect(resolveContentType('file.unknownbin', Buffer.from([0x00, 0x01, 0x02]))).toBe(
      'application/octet-stream',
    )
  })

  it('unknown ext + GBK 文本 → text/plain', () => {
    const gbk = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]) // GBK "你好"
    expect(resolveContentType('file.cfg', gbk)).toBe('text/plain; charset=utf-8')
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
