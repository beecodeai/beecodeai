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

  it('GBK 中文 → true', () => {
    expect(isTextBuffer(Buffer.from([0xc4, 0xe3, 0xba, 0xc3]))).toBe(true)
  })

  it('Latin-1 → true', () => {
    expect(isTextBuffer(Buffer.from([0xe9, 0xe8, 0xed]))).toBe(true)
  })

  it('UTF-8 + 坏字节 → true', () => {
    expect(isTextBuffer(Buffer.from([0x48, 0x65, 0x6c, 0x6c, 0x6f, 0xff, 0x0a]))).toBe(true)
  })

  it('空 buffer → true', () => {
    expect(isTextBuffer(Buffer.alloc(0))).toBe(true)
  })

  it('含 null 字节 → false', () => {
    expect(isTextBuffer(Buffer.from([0x48, 0x65, 0x00, 0x6c, 0x6c, 0x6f]))).toBe(false)
  })

  it('GZ 文件头（含 0x00）→ false', () => {
    expect(isTextBuffer(Buffer.from([0x1f, 0x8b, 0x08, 0x00]))).toBe(false)
  })

  it('ZIP 文件头（无 null）→ true（由 Layer 2 兜底）', () => {
    expect(isTextBuffer(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true)
  })

  // UTF-16 BOM
  it('UTF-16LE BOM (FF FE) → true', () => {
    const bom = Buffer.from([0xff, 0xfe])
    expect(isTextBuffer(bom)).toBe(true)
    // "hello" in UTF-16LE: 68 00 65 00 6c 00 6c 00 6f 00
    const buf = Buffer.from([0xff, 0xfe, 0x68, 0x00, 0x65, 0x00, 0x6c, 0x00])
    expect(isTextBuffer(buf)).toBe(true)
  })

  it('UTF-16BE BOM (FE FF) → true', () => {
    const bom = Buffer.from([0xfe, 0xff])
    expect(isTextBuffer(bom)).toBe(true)
  })
})

describe('resolveContentType', () => {
  const txtBuf = Buffer.from('text')

  // === Layer 1: Override（保留 charset） ===
  it('.ts → text/javascript; charset=utf-8', () => {
    expect(resolveContentType('file.ts', txtBuf)).toBe('text/javascript; charset=utf-8')
  })

  it('.py → text/x-python; charset=utf-8', () => {
    expect(resolveContentType('file.py', txtBuf)).toBe('text/x-python; charset=utf-8')
  })

  // === Layer 2: mime-types（保留 charset） ===
  it('.txt → text/plain; charset=utf-8', () => {
    expect(resolveContentType('file.txt', txtBuf)).toBe('text/plain; charset=utf-8')
  })

  it('.png → image/png', () => {
    expect(resolveContentType('file.png', txtBuf)).toBe('image/png')
  })

  it('.docx → office MIME', () => {
    expect(resolveContentType('file.docx', txtBuf)).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    )
  })

  // === Layer 3: 宽松文本检测（无 charset） ===
  it('.acceptance text → text/plain（无 charset，浏览器自行决定编码）', () => {
    expect(resolveContentType('file.acceptance', Buffer.from('VAR=value\n'))).toBe('text/plain')
  })

  it('.go source → text/plain', () => {
    expect(resolveContentType('file.go', Buffer.from('package main'))).toBe('text/plain')
  })

  it('.cfg GBK text → text/plain', () => {
    expect(resolveContentType('file.cfg', Buffer.from([0xc4, 0xe3, 0xba, 0xc3]))).toBe('text/plain')
  })

  it('unknown ext + binary（含 null）→ application/octet-stream', () => {
    expect(resolveContentType('file.unknown', Buffer.from([0x00, 0x01, 0x02]))).toBe(
      'application/octet-stream',
    )
  })

  it('unknown ext + UTF-16LE BOM 文本 → text/plain', () => {
    const buf = Buffer.from([0xff, 0xfe, 0x68, 0x00, 0x65, 0x00, 0x6c, 0x00])
    expect(resolveContentType('file.config', buf)).toBe('text/plain')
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
