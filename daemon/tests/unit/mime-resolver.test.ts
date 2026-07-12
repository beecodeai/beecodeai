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

  it('单个字符 → true', () => {
    expect(isTextBuffer(Buffer.from('a'))).toBe(true)
  })

  it('含 null 字节 → false（二进制）', () => {
    const buf = Buffer.from([0x48, 0x65, 0x00, 0x6c, 0x6c, 0x6f])
    expect(isTextBuffer(buf)).toBe(false)
  })

  it('无效 UTF-8 → false', () => {
    // 0xFF 是无效的 UTF-8 前导字节
    const buf = Buffer.from([0xff, 0xfe, 0x00, 0x00])
    expect(isTextBuffer(buf)).toBe(false)
  })

  it('PNG 文件头 → false', () => {
    const buf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(isTextBuffer(buf)).toBe(false)
  })

  it('ZIP 文件头 → true（合法 UTF-8，文本检测无法区分）', () => {
    // PK.. 是合法 UTF-8，但没有 null 字节 - 这就是为什么需要 Layer 2
    const buf = Buffer.from([0x50, 0x4b, 0x03, 0x04])
    expect(isTextBuffer(buf)).toBe(true)
  })

  it('UTF-8 3 字节序列各截断点 → text', () => {
    // 你 = E4 BD A0（3 字节）
    const full = Buffer.from('你')
    expect(isTextBuffer(full)).toBe(true)
    // 截在 1 字节（E4）
    expect(isTextBuffer(full.subarray(0, 1))).toBe(true)
    // 截在 2 字节（E4 BD）
    expect(isTextBuffer(full.subarray(0, 2))).toBe(true)
  })

  it('UTF-8 4 字节序列各截断点 → text', () => {
    // 😀 = F0 9F 98 80（4 字节）
    const full = Buffer.from('😀')
    expect(isTextBuffer(full)).toBe(true)
    for (let i = 1; i < 4; i++) {
      expect(isTextBuffer(full.subarray(0, i))).toBe(true)
    }
  })

  it('512 字节边界截断多字节字符 → text（codex 复现用例）', () => {
    // 511 个 'A'（0x41）+ 中文 '你'（3 字节）= 514 字节
    // 512 字节截样会切在 '你' 中间，剥离末尾字节后应识别为 text
    const buf = Buffer.concat([Buffer.alloc(511, 0x41), Buffer.from('你')])
    expect(isTextBuffer(buf.subarray(0, 512))).toBe(true)
    expect(isTextBuffer(buf.subarray(0, 513))).toBe(true)
    expect(isTextBuffer(buf)).toBe(true)
  })

  it('非法单字节 → false（不误判为文本）', () => {
    // 这些不是合法的 UTF-8 lead byte，剥离后不应误判
    expect(isTextBuffer(Buffer.from([0xff]))).toBe(false)
    expect(isTextBuffer(Buffer.from([0xfe]))).toBe(false)
    expect(isTextBuffer(Buffer.from([0xc0]))).toBe(false) // overlong
    expect(isTextBuffer(Buffer.from([0xc1]))).toBe(false) // overlong
    expect(isTextBuffer(Buffer.from([0xf5]))).toBe(false) // beyond Unicode
    expect(isTextBuffer(Buffer.from([0x80]))).toBe(false) // standalone continuation
  })

  it('ASCII + 非法尾字节 → false（只剥离合法不完整序列）', () => {
    // 尾部非法字节不能当作"被截断的多字节序列"
    expect(isTextBuffer(Buffer.from([0x61, 0x62, 0x63, 0x80]))).toBe(false)
    expect(isTextBuffer(Buffer.from([0x61, 0xc0]))).toBe(false)
    expect(isTextBuffer(Buffer.from([0x61, 0xfe]))).toBe(false)
  })

  it('overlong / surrogate / beyond → false', () => {
    // 这些在 UTF-8 中永远非法，即使作为截断样本也不应通过
    expect(isTextBuffer(Buffer.from([0x61, 0xe0, 0x80]))).toBe(false) // overlong 3-byte
    expect(isTextBuffer(Buffer.from([0x61, 0xf0, 0x80]))).toBe(false) // overlong 4-byte
    expect(isTextBuffer(Buffer.from([0x61, 0xf4, 0x90]))).toBe(false) // beyond Unicode
    expect(isTextBuffer(Buffer.from([0x61, 0xed, 0xa0]))).toBe(false) // surrogate
  })
})

describe('resolveContentType', () => {
  // === Layer 1: Override 测试 ===
  it('.ts → text/javascript（Layer 1 override）', () => {
    const buf = Buffer.from('const x = 1')
    expect(resolveContentType('file.ts', buf)).toBe('text/javascript; charset=utf-8')
  })

  it('.tsx → text/javascript（Layer 1 override）', () => {
    const buf = Buffer.from('<div>hello</div>')
    expect(resolveContentType('file.tsx', buf)).toBe('text/javascript; charset=utf-8')
  })

  it('.py → text/x-python（Layer 1 override）', () => {
    const buf = Buffer.from('print("hello")')
    expect(resolveContentType('file.py', buf)).toBe('text/x-python; charset=utf-8')
  })

  // === Layer 2: mime-types 库测试 ===
  it('.txt → text/plain（mime-types 库）', () => {
    const buf = Buffer.from('plain text')
    expect(resolveContentType('file.txt', buf)).toBe('text/plain; charset=utf-8')
  })

  it('.md → text/markdown（mime-types 库）', () => {
    const buf = Buffer.from('# hello')
    expect(resolveContentType('file.md', buf)).toBe('text/markdown; charset=utf-8')
  })

  it('.json → application/json（mime-types 库）', () => {
    const buf = Buffer.from('{"key": "value"}')
    expect(resolveContentType('file.json', buf)).toBe('application/json; charset=utf-8')
  })

  it('.png → image/png（mime-types 库，无 charset）', () => {
    const buf = Buffer.from([0x89, 0x50, 0x4e, 0x47])
    expect(resolveContentType('file.png', buf)).toBe('image/png')
  })

  it('.pdf → application/pdf（mime-types 库，无 charset）', () => {
    const buf = Buffer.from('%PDF-1.4')
    expect(resolveContentType('file.pdf', buf)).toBe('application/pdf')
  })

  it('.zip → application/zip（mime-types 库，无 charset）', () => {
    const buf = Buffer.from([0x50, 0x4b, 0x03, 0x04])
    expect(resolveContentType('file.zip', buf)).toBe('application/zip')
  })

  it('.woff → font/woff（mime-types 库，Layer 1 无覆盖）', () => {
    const buf = Buffer.from([0x77, 0x4f, 0x46, 0x46]) // wOFF
    expect(resolveContentType('file.woff', buf)).toBe('font/woff')
  })

  it('.docx → 正确的 office MIME（mime-types 库）', () => {
    const buf = Buffer.from([0x50, 0x4b, 0x03, 0x04])
    expect(resolveContentType('file.docx', buf)).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    )
  })

  it('.toml → application/toml（mime-types 库，无 charset）', () => {
    const buf = Buffer.from('[section]\nkey = "value"')
    expect(resolveContentType('file.toml', buf)).toBe('application/toml')
  })

  it('.conf → text/plain（mime-types 库覆盖了常用配置扩展）', () => {
    const buf = Buffer.from('option=value')
    expect(resolveContentType('file.conf', buf)).toBe('text/plain; charset=utf-8')
  })

  // === Layer 3: 文本检测兜底 ===
  it('.acceptance → text/plain（Layer 3 文本检测）', () => {
    const buf = Buffer.from('VAR=value\n')
    expect(resolveContentType('file.acceptance', buf)).toBe('text/plain; charset=utf-8')
  })

  it('.env → text/plain（Layer 3 文本检测）', () => {
    const buf = Buffer.from('KEY=value\n')
    expect(resolveContentType('file.env', buf)).toBe('text/plain; charset=utf-8')
  })

  it('.cfg → text/plain（Layer 3 文本检测）', () => {
    const buf = Buffer.from('[config]')
    expect(resolveContentType('file.cfg', buf)).toBe('text/plain; charset=utf-8')
  })

  it('.go → text/plain（Layer 3 文本检测）', () => {
    const buf = Buffer.from('package main\nfunc main() {}')
    expect(resolveContentType('file.go', buf)).toBe('text/plain; charset=utf-8')
  })

  it('.vue → text/plain（Layer 3 文本检测）', () => {
    const buf = Buffer.from('<template>hello</template>')
    expect(resolveContentType('file.vue', buf)).toBe('text/plain; charset=utf-8')
  })

  it('.svelte → text/plain（Layer 3 文本检测）', () => {
    const buf = Buffer.from('<script>let x=1</script>')
    expect(resolveContentType('file.svelte', buf)).toBe('text/plain; charset=utf-8')
  })

  it('.dockerfile → text/plain（Layer 3 文本检测）', () => {
    const buf = Buffer.from('FROM node:24')
    expect(resolveContentType('file.dockerfile', buf)).toBe('text/plain; charset=utf-8')
  })

  it('.makefile → text/plain（Layer 3 文本检测）', () => {
    const buf = Buffer.from('all:\n\techo ok')
    expect(resolveContentType('Makefile', buf)).toBe('text/plain; charset=utf-8')
  })

  it('unknown ext + binary content → application/octet-stream', () => {
    const buf = Buffer.from([0x00, 0x01, 0x02, 0x03])
    expect(resolveContentType('file.unknownbin', buf)).toBe('application/octet-stream')
  })

  // === 边界情况 ===
  it('无扩展名 → text/plain（Layer 3 文本检测）', () => {
    const buf = Buffer.from('some content')
    expect(resolveContentType('Makefile', buf)).toBe('text/plain; charset=utf-8')
  })

  it('UUID 格式文件名 .acceptance', () => {
    const buf = Buffer.from('env content')
    const filename = '019f549d-e3cb-73ce-94cc-47a452571300.acceptance'
    expect(resolveContentType(filename, buf)).toBe('text/plain; charset=utf-8')
  })

  // === 回归测试：确认 mimeMap 原有类型不变 ===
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
  ] as const)('.%s → %s（回归确认）', (ext, expected) => {
    const buf = Buffer.from('content')
    expect(resolveContentType(`file.${ext}`, buf)).toBe(expected)
  })
})
