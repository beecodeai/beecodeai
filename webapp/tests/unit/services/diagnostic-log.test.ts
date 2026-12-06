import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getServerUrl: vi.fn(() => 'https://server.test'),
  buildId: '20260816051456-testbuild' as string | undefined,
  platform: 'android',
  appVersion: '1.2.3',
  appBuild: '456',
  fsWriteFile: vi.fn(),
  fsReaddir: vi.fn(),
}))

vi.mock('@/services/server-url', () => ({ getServerUrl: mocks.getServerUrl }))
vi.mock('@/lib/build-id', () => ({
  get buildId() {
    return mocks.buildId
  },
}))
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => mocks.platform },
  registerPlugin: () => ({}),
}))
vi.mock('@capacitor/app', () => ({
  App: {
    getInfo: async () => ({ version: mocks.appVersion, build: mocks.appBuild }),
  },
}))
vi.mock('@capacitor/filesystem', () => ({
  Directory: { Data: 'DATA' },
  Encoding: { UTF8: 'utf8' },
  Filesystem: {
    readdir: mocks.fsReaddir,
    readFile: vi.fn(),
    appendFile: vi.fn(),
    writeFile: mocks.fsWriteFile,
    rename: vi.fn(),
    deleteFile: vi.fn(),
  },
}))

import {
  buildExcerpt,
  byteWindow,
  DiagnosticLog,
  type DiagnosticSegment,
  type DiagnosticStorage,
  escapeNewlines,
  formatErrorLine,
  formatLogLine,
  isSdkLine,
  MAX_RETAINED_FILES,
  NATIVE_TOTAL_CAP_BYTES,
  PREVIEW_LINES_PER_SEGMENT,
  WEB_CAP_BYTES,
} from '@/services/diagnostic-log'

const encoder = new TextEncoder()

function bytes(value: string): number {
  return encoder.encode(value).length
}

class InMemoryStorage implements DiagnosticStorage {
  readonly files = new Map<string, string>()

  async list() {
    return [...this.files].map(([name, data]) => ({ name, size: bytes(data) }))
  }

  async read(name: string) {
    const data = this.files.get(name)
    if (data === undefined) throw new Error(`missing: ${name}`)
    return data
  }

  async append(name: string, data: string) {
    this.files.set(name, (this.files.get(name) ?? '') + data)
  }

  async write(name: string, data: string) {
    this.files.set(name, data)
  }

  async rename(from: string, to: string) {
    const data = this.files.get(from)
    if (data === undefined) throw new Error(`missing: ${from}`)
    this.files.delete(from)
    this.files.set(to, data)
  }

  async delete(name: string) {
    this.files.delete(name)
  }
}

const ISO = '2026-10-04T08:18:01.000Z'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getServerUrl.mockReturnValue('https://server.test')
  mocks.buildId = '20260816051456-testbuild'
  mocks.platform = 'android'
})

describe('CapacitorStorage 首次访问', () => {
  it('先确保目录存在再 readdir，避免目录不存在时多一条 [app:error]', async () => {
    const order: string[] = []
    mocks.fsWriteFile.mockImplementation(async () => {
      order.push('write')
    })
    mocks.fsReaddir.mockImplementation(async () => {
      order.push('readdir')
      return { files: [] }
    })

    const log = new DiagnosticLog({ native: true })
    await log.getSummary()
    await log.getSummary()

    expect(order).toEqual(['write', 'readdir', 'readdir'])
    expect(mocks.fsWriteFile).toHaveBeenCalledWith({
      directory: 'DATA',
      path: 'diagnostics/.keep',
      data: '',
      encoding: 'utf8',
      recursive: true,
    })
  })
})

describe('formatLogLine', () => {
  it('passes SDK lines through unchanged', () => {
    const sdkLine = `[${ISO}] [sdk:warn] WS attempt timed out {"attemptId":1}`
    expect(isSdkLine(sdkLine)).toBe(true)
    expect(formatLogLine('warn', [sdkLine])).toBe(sdkLine)
  })

  it('wraps non-SDK console calls as [app:<level>] with space-joined arguments', () => {
    const line = formatLogLine('info', ['hello', 42, { a: 1 }])
    expect(line).toMatch(/^\[.+\] \[app:info\] hello 42 \{"a":1\}$/)
  })

  it('escapes newlines so one call stays one line', () => {
    const line = formatLogLine('warn', ['first\nsecond'])
    expect(line).toContain('first\\nsecond')
    expect(line.split('\n')).toHaveLength(1)
  })

  it('does not treat app lines as SDK lines', () => {
    expect(isSdkLine('[2026-10-04T08:18:01.000Z] [app:info] x')).toBe(false)
  })

  it('escapes newlines in error lines', () => {
    const line = formatErrorLine('uncaught', new Error('boom\nstack'))
    expect(line).toContain('boom\\nstack')
    expect(line.split('\n')).toHaveLength(1)
  })

  it('把 componentStack 写进错误行，进程被杀后还能定位到组件', () => {
    const line = formatErrorLine('error-boundary', new Error('boom'), '\n    at Boom\n    at App')
    expect(line).toContain('componentStack:')
    expect(line).toContain('at Boom')
    expect(line.split('\n')).toHaveLength(1)
  })

  it('没有 componentStack 时不写这一段的空壳', () => {
    const line = formatErrorLine('uncaught', new Error('boom'))
    expect(line).not.toContain('componentStack')
  })

  it('exposes escapeNewlines as a standalone helper', () => {
    expect(escapeNewlines('a\r\nb\rc\nd')).toBe('a\\nb\\nc\\nd')
  })
})

describe('Web 内存 sink', () => {
  it('记录条数 / 时间范围 / 字节数，capBytes 为 2MB', async () => {
    const log = new DiagnosticLog({ native: false })
    const older = `[2026-10-04T08:00:00.000Z] [app:info] first`
    const newer = `[2026-10-04T08:05:00.000Z] [app:info] second`
    log.recordLine(older)
    log.recordLine(newer)

    const summary = await log.getSummary()
    expect(summary.oldest).toBe('2026-10-04T08:00:00.000Z')
    expect(summary.newest).toBe('2026-10-04T08:05:00.000Z')
    expect(summary.bytes).toBe(bytes(older) + 1 + bytes(newer) + 1)
    expect(summary.capBytes).toBe(WEB_CAP_BYTES)
    expect(summary.available).toBe(true)
  })

  it('超上限时按字节淘汰最旧，且 body 保留在 exportText 中', async () => {
    const log = new DiagnosticLog({ native: false })
    log.recordLine('x'.repeat(WEB_CAP_BYTES + 10))
    expect((await log.getSummary()).bytes).toBe(0)

    const kept = `[${ISO}] [app:info] kept`
    log.recordLine(kept)
    const summary = await log.getSummary()
    expect(summary.oldest).toBe(ISO)

    const text = await log.exportText()
    expect(text).toContain(kept)
  })

  it('exportText 输出 header 字段且不泄漏 token', async () => {
    const secret = 'session-token-super-secret'
    localStorage.setItem('beecodeai.humanSession:https://server.test', secret)
    const log = new DiagnosticLog({ native: false })
    log.recordLine(`[${ISO}] [app:warn] something`)

    const text = await log.exportText()
    expect(text).toContain('===== 艺爪编程诊断日志 =====')
    expect(text).toContain('buildId=20260816051456-testbuild')
    expect(text).toContain('version=1.2.3 build=456 platform=android')
    expect(text).toContain('SERVER   https://server.test')
    expect(text).toContain('DEVICE   ua=')
    expect(text).toMatch(/EXPORTED \d{4}-\d{2}-\d{2}T/)
    expect(text).toContain('====')
    expect(text).not.toContain(secret)
    localStorage.removeItem('beecodeai.humanSession:https://server.test')
  })

  it('header 在 App.getInfo 失败时使用兜底值', async () => {
    const appModule = await import('@capacitor/app')
    vi.spyOn(appModule.App, 'getInfo').mockRejectedValueOnce(new Error('unavailable'))
    const log = new DiagnosticLog({ native: false })
    const text = await log.exportText()
    expect(text).toContain('version=unknown build=unknown')
  })
})

describe('native 文件 sink', () => {
  it('append 到 diagnostics 目录并汇总条数/时间范围/大小', async () => {
    const storage = new InMemoryStorage()
    const log = new DiagnosticLog({ native: true, storage })
    log.recordLine(`[2026-10-04T08:00:00.000Z] [app:info] a`)
    log.recordLine(`[2026-10-04T09:00:00.000Z] [app:warn] b`)
    await log.flush()

    expect([...storage.files.keys()]).toEqual(['app.log'])
    const summary = await log.getSummary()
    expect(summary.oldest).toBe('2026-10-04T08:00:00.000Z')
    expect(summary.newest).toBe('2026-10-04T09:00:00.000Z')
    expect(summary.capBytes).toBe(NATIVE_TOTAL_CAP_BYTES)
    expect(summary.bytes).toBeGreaterThan(0)
  })

  it('单文件超过 2MB 时轮转，保留最多 5 个文件', async () => {
    const storage = new InMemoryStorage()
    const log = new DiagnosticLog({ native: true, storage })
    for (let i = 0; i < MAX_RETAINED_FILES + 2; i++) {
      log.recordLine('y'.repeat(1_500_000))
      await log.flush()
    }

    const names = [...storage.files.keys()]
    expect(names).toContain('app.log')
    const rotations = names.filter((name) => name !== 'app.log')
    expect(rotations).toHaveLength(MAX_RETAINED_FILES - 1)
    expect(names).toHaveLength(MAX_RETAINED_FILES)
  })

  it('轮转文件按时间戳升序、app.log 最后参与时间范围计算', async () => {
    const storage = new InMemoryStorage()
    const log = new DiagnosticLog({ native: true, storage })
    log.recordLine(`[2026-10-04T08:00:00.000Z] [app:info] ${'z'.repeat(1_500_000)}`)
    await log.flush()
    log.recordLine(`[2026-10-04T09:00:00.000Z] [app:info] ${'z'.repeat(1_500_000)}`)
    await log.flush()

    const summary = await log.getSummary()
    expect(summary.oldest).toBe('2026-10-04T08:00:00.000Z')
    expect(summary.newest).toBe('2026-10-04T09:00:00.000Z')
  })

  it('读取失败时 available=false，但不影响已有汇总', async () => {
    const storage = new InMemoryStorage()
    const log = new DiagnosticLog({ native: true, storage })
    log.recordLine(`[${ISO}] [app:info] ok`)
    await log.flush()
    vi.spyOn(storage, 'append').mockRejectedValueOnce(new Error('disk full'))
    log.recordLine('will fail')
    await log.flush()
    const summary = await log.getSummary()
    expect(summary.available).toBe(false)
  })
})

function makeSegment(overrides: Partial<DiagnosticSegment> = {}): DiagnosticSegment {
  return {
    key: 'server',
    title: 'Server 日志',
    bytes: 1234,
    shownBytes: 1234,
    truncated: false,
    missing: false,
    text: '',
    ...overrides,
  }
}

describe('byteWindow', () => {
  it('超过 2MB 时保留头 512KB + 尾，标注截断', () => {
    const head = 'H'.repeat(600 * 1024)
    const middle = 'M'.repeat(3 * 1024 * 1024)
    const tail = 'T'.repeat(2 * 1024 * 1024)
    const window = byteWindow(`${head}${middle}${tail}`)
    expect(window.truncated).toBe(true)
    expect(window.text).toContain('中间已截断')
    expect(window.text).toContain(head.slice(0, 200))
    expect(window.text).toContain(tail.slice(-200))
    expect(bytes(window.text)).toBeLessThanOrEqual(2 * 1024 * 1024 + 512)
  })
})

describe('buildExcerpt', () => {
  it('每段最近 50 行；真的截了才在段头写「最近 50 行」', () => {
    const lines = Array.from(
      { length: PREVIEW_LINES_PER_SEGMENT + 10 },
      (_, index) => `line-${index}`,
    )
    const excerpt = buildExcerpt([makeSegment({ text: lines.join('\n') })])
    expect(excerpt.text).toContain(`最近 ${PREVIEW_LINES_PER_SEGMENT} 行`)
    expect(excerpt.text).toContain('line-10')
    expect(excerpt.text).toContain(`line-${PREVIEW_LINES_PER_SEGMENT + 9}`)
    expect(excerpt.text).not.toContain('line-9\n')
  })

  it('native 只给 50 行时用 omitted 说明，不按行数反推', () => {
    const lines = Array.from({ length: PREVIEW_LINES_PER_SEGMENT }, (_, index) => `line-${index}`)
    const excerpt = buildExcerpt([makeSegment({ text: lines.join('\n'), omitted: true })])
    expect(excerpt.text).toContain(`最近 ${PREVIEW_LINES_PER_SEGMENT} 行`)
  })

  it('读不到的一段写段头和原因，其余段照常', () => {
    const excerpt = buildExcerpt([
      makeSegment({ title: '客户端日志', error: 'app.1.log：permission denied', text: '' }),
      makeSegment({ text: 'server-line' }),
    ])
    expect(excerpt.text).toContain('===== 客户端日志 · 读取失败 =====')
    expect(excerpt.text).toContain('（读取失败：app.1.log：permission denied）')
    expect(excerpt.text).toContain('server-line')
  })

  it('缺失 / 空段保留段头', () => {
    const excerpt = buildExcerpt([
      makeSegment({ key: 'meili', title: '搜索日志', missing: true, bytes: 0 }),
      makeSegment({ key: 'backup', title: '备份日志', bytes: 0 }),
    ])
    expect(excerpt.text).toContain('===== 搜索日志 · 没有这个文件 =====')
    expect(excerpt.text).toContain('===== 备份日志 · 空 =====')
  })
})

describe('客户端段为空', () => {
  it('内存客户端日志没有日志时是「空」，不是「没有这个文件」', async () => {
    const log = new DiagnosticLog({ native: false })
    const segment = await log.exportClientSegment()
    expect(segment.bytes).toBe(0)
    expect(segment.missing).toBe(false)
    expect(buildExcerpt([segment]).text).toContain('===== 客户端日志 · 空 =====')
    expect(buildExcerpt([segment]).text).toContain('（空）')
  })

  it('native 文件客户端日志没有文件时仍是「没有这个文件」', async () => {
    const storage = new InMemoryStorage()
    const log = new DiagnosticLog({ native: true, storage })
    const segment = await log.exportClientSegment()
    expect(segment.missing).toBe(true)
  })
})

describe('客户端段读取失败', () => {
  it('文件名与原因写进客户端段，exportClientSegment 带 error', async () => {
    const storage = new InMemoryStorage()
    storage.files.set('app.1.log', `[${ISO}] [app:info] old\n`)
    storage.files.set('app.log', `[${ISO}] [app:info] ok\n`)
    const log = new DiagnosticLog({ native: true, storage })
    vi.spyOn(storage, 'read').mockImplementation(async (name: string) => {
      if (name === 'app.1.log') throw new Error('permission denied')
      return storage.files.get(name) ?? ''
    })
    const segment = await log.exportClientSegment()
    expect(segment.error).toContain('app.1.log')
    expect(segment.error).toContain('permission denied')
    expect(segment.text).toContain('（读取失败：app.1.log：permission denied）')
  })

  it('getSummary 用 JS 选出的首尾文件名读边界，不整份读', async () => {
    const storage = new InMemoryStorage()
    storage.files.set('app.1.log', `[2026-10-04T08:00:00.000Z] [app:info] a\n`)
    storage.files.set('app.log', `[2026-10-04T09:00:00.000Z] [app:info] b\n`)
    const readEdges = vi.fn(async () => ({
      oldest: '2026-10-04T08:00:00.000Z',
      newest: '2026-10-04T09:00:00.000Z',
    }))
    const log = new DiagnosticLog({ native: true, storage, readEdges })
    const read = vi.spyOn(storage, 'read')
    const summary = await log.getSummary()
    expect(readEdges).toHaveBeenCalledWith(['app.1.log', 'app.log'])
    expect(read).not.toHaveBeenCalled()
    expect(summary.oldest).toBe('2026-10-04T08:00:00.000Z')
    expect(summary.newest).toBe('2026-10-04T09:00:00.000Z')
  })
})
