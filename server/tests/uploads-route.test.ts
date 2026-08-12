/**
 * uploads 路由测试 — GET /uploads/:date/:filename 的文件名处理
 *
 * 覆盖：sanitizeDownloadName、rfc5987Encode 纯函数，
 * 以及路由层面的 ?name= 和 ?download=1 行为。
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp, rfc5987Encode, sanitizeDownloadName } from '../src/app-builder'

const originalEnv = { ...process.env }
const TEST_DIR = join(__dirname, '..', '..', 'data', 'uploads-test')

let app: ReturnType<typeof buildApp>

beforeAll(async () => {
  process.env.BEECODEAI_ENV = 'dev'
  process.env.BEECODEAI_DIR = TEST_DIR
  process.env.BEECODEAI_DB_PATH = 'data/uploads-test.db'
  // app.get('/uploads/:date/:filename') 读取 join(getBeecodeaiDir(), 'uploads', date, filename)
  // 完整路径为 TEST_DIR/uploads/date/filename
  const uploadDir = join(TEST_DIR, 'uploads', '20260715')
  await mkdir(uploadDir, { recursive: true })
  await writeFile(join(uploadDir, 'a1b2c3d4-e5f6-7890-abcd-ef1234567890.txt'), 'hello')
  app = buildApp({
    registry: { activeCount: 0 },
    router: { dispatch: async () => null },
    pkg: { version: '0.1.0', dependencies: {} },
  } as never)
})

afterAll(async () => {
  process.env = { ...originalEnv }
  await rm(TEST_DIR, { recursive: true, force: true })
})

// ---- 纯函数测试 ----

describe('sanitizeDownloadName', () => {
  it('正常文件名原样返回', () => {
    expect(sanitizeDownloadName('report.pdf')).toBe('report.pdf')
  })

  it('空输入返回空串', () => {
    expect(sanitizeDownloadName('')).toBe('')
    expect(sanitizeDownloadName(undefined)).toBe('')
  })

  it('去除路径分隔符', () => {
    expect(sanitizeDownloadName('etc/passwd')).toBe('etcpasswd')
    // 反斜杠移除后首尾点号被清除（防隐藏文件）
    expect(sanitizeDownloadName('a\\b\\c.txt')).toBe('abc.txt')
  })

  it('去除控制字符', () => {
    expect(sanitizeDownloadName('test\r\n.pdf')).toBe('test.pdf')
    expect(sanitizeDownloadName('ab\x00c.txt')).toBe('abc.txt')
  })

  it('去除首尾空格和点号', () => {
    expect(sanitizeDownloadName('  file.txt  ')).toBe('file.txt')
    expect(sanitizeDownloadName('...hidden')).toBe('hidden')
    expect(sanitizeDownloadName('.gitignore.')).toBe('gitignore')
  })

  it('过滤后全空返回空串', () => {
    expect(sanitizeDownloadName(' . ')).toBe('')
    expect(sanitizeDownloadName('\x00\x1f')).toBe('')
  })

  it('中文文件名保留', () => {
    expect(sanitizeDownloadName('报告.pdf')).toBe('报告.pdf')
  })

  it('emoji 文件名保留', () => {
    expect(sanitizeDownloadName('😀.txt')).toBe('😀.txt')
  })

  it('移除 Unicode 格式控制字符（U+202E RLO）', () => {
    // ‮ = RIGHT-TO-LEFT OVERRIDE，常用于伪装文件扩展名
    expect(sanitizeDownloadName('invoice‮gpj.exe')).toBe('invoicegpj.exe')
  })

  it('≤64 code points 不截断', () => {
    const name51 = `${'a'.repeat(50)}.pdf`
    expect(sanitizeDownloadName(name51).length).toBeLessThanOrEqual(64)
    expect(sanitizeDownloadName(name51)).toBe(name51)
  })

  it('>64 code points 截断并保留扩展名', () => {
    const long = `${'a'.repeat(100)}.pdf`
    const result = sanitizeDownloadName(long)
    expect([...result].length).toBeLessThanOrEqual(64)
    expect(result.endsWith('.pdf')).toBe(true)
  })

  it('>64 且无扩展名则直接截断', () => {
    const long = 'x'.repeat(100)
    const result = sanitizeDownloadName(long)
    expect([...result].length).toBe(64)
    expect(result).toBe('x'.repeat(64))
  })

  it('扩展名本身 ≥64 code points 时截断为 64 字符', () => {
    const longExt = `a.${'b'.repeat(63)}`
    const result = sanitizeDownloadName(longExt)
    expect([...result].length).toBe(64)
  })
})

describe('rfc5987Encode', () => {
  it('纯 ASCII 文件名正常编码', () => {
    const encoded = rfc5987Encode('report.pdf')
    // 解码回来应该一致
    expect(decodeURIComponent(encoded)).toBe('report.pdf')
  })

  it('空格被编码为 %20', () => {
    expect(rfc5987Encode('my file.txt')).toContain('%20')
  })

  it("' ( ) * 被额外 percent-encode", () => {
    const encoded = rfc5987Encode("it's(ok)*.pdf")
    expect(encoded).not.toContain("'")
    expect(encoded).not.toContain('(')
    expect(encoded).not.toContain(')')
    expect(encoded).not.toContain('*')
  })

  it('中文文件名编码', () => {
    const encoded = rfc5987Encode('报告.pdf')
    expect(encoded).toContain('%')
    expect(decodeURIComponent(encoded)).toBe('报告.pdf')
  })
})

// ---- 路由测试 ----

describe('GET /uploads/:date/:filename', () => {
  const UUID_FILE = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890.txt'

  it('非法 date 格式被拒绝', async () => {
    const res = await app.request('/uploads/baddate/a-b-c.txt')
    expect(res.status).toBe(400)
  })

  it('有 ?name= 时返回 inline + filename*=UTF-8', async () => {
    const res = await app.request(`/uploads/20260715/${UUID_FILE}?name=report.pdf`)
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Disposition')).toBe("inline; filename*=UTF-8''report.pdf")
  })

  it('?name= + ?download=1 时返回 attachment', async () => {
    const res = await app.request(`/uploads/20260715/${UUID_FILE}?name=data.csv&download=1`)
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Disposition')).toBe("attachment; filename*=UTF-8''data.csv")
  })

  it('?name= 中文被 RFC 5987 编码', async () => {
    const res = await app.request(
      `/uploads/20260715/${UUID_FILE}?name=${encodeURIComponent('报告.pdf')}`,
    )
    expect(res.status).toBe(200)
    const cd = res.headers.get('Content-Disposition') ?? ''
    expect(cd).toContain('inline')
    expect(cd).toContain(`filename*=UTF-8''`)
    expect(cd).toContain('%E6%8A%A5%E5%91%8A')
  })

  it('?name= 含路径分隔符被过滤后仍返回合法头', async () => {
    const res = await app.request(`/uploads/20260715/${UUID_FILE}?name=../../etc/passwd`)
    expect(res.status).toBe(200)
    const cd = res.headers.get('Content-Disposition') ?? ''
    // 分隔符被移除，不应保留 / 或 ..
    expect(cd).not.toContain('../')
    expect(cd).not.toContain('/')
  })

  it('无 ?name= 时已知 MIME 不返回 Content-Disposition', async () => {
    const res = await app.request(`/uploads/20260715/${UUID_FILE}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Disposition')).toBeNull()
  })
})
