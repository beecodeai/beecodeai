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
  appendHostSection,
  buildDiagnosticExcerpt,
  DiagnosticLog,
  type DiagnosticStorage,
  EXCERPT_BUDGET_BYTES,
  escapeNewlines,
  formatErrorLine,
  formatLogLine,
  isSdkLine,
  MAX_RETAINED_FILES,
  NATIVE_TOTAL_CAP_BYTES,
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
    expect(summary.count).toBe(2)
    expect(summary.oldest).toBe('2026-10-04T08:00:00.000Z')
    expect(summary.newest).toBe('2026-10-04T08:05:00.000Z')
    expect(summary.bytes).toBe(bytes(older) + 1 + bytes(newer) + 1)
    expect(summary.capBytes).toBe(WEB_CAP_BYTES)
    expect(summary.available).toBe(true)
  })

  it('超上限时按字节淘汰最旧，且 body 保留在 exportText 中', async () => {
    const log = new DiagnosticLog({ native: false })
    log.recordLine('x'.repeat(WEB_CAP_BYTES + 10))
    expect((await log.getSummary()).count).toBe(0)

    const kept = `[${ISO}] [app:info] kept`
    log.recordLine(kept)
    const summary = await log.getSummary()
    expect(summary.count).toBe(1)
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
    expect(summary.count).toBe(2)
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

    const summary = await log.getSummary()
    expect(summary.count).toBe(MAX_RETAINED_FILES)
  })

  it('轮转文件按时间戳升序、app.log 最后参与时间范围计算', async () => {
    const storage = new InMemoryStorage()
    const log = new DiagnosticLog({ native: true, storage })
    log.recordLine(`[2026-10-04T08:00:00.000Z] [app:info] ${'z'.repeat(1_500_000)}`)
    await log.flush()
    log.recordLine(`[2026-10-04T09:00:00.000Z] [app:info] ${'z'.repeat(1_500_000)}`)
    await log.flush()

    const summary = await log.getSummary()
    expect(summary.count).toBe(2)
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
    expect(summary.count).toBe(1)
  })
})

describe('buildDiagnosticExcerpt', () => {
  function bigLog(prefix: string, lines: number, errorAt: number): string {
    const out: string[] = []
    for (let index = 0; index < lines; index += 1) {
      const stamp = `[2026-10-04T08:00:${String(index % 60).padStart(2, '0')}.000Z] [${prefix}:`
      if (index === errorAt) out.push(`${stamp}error] boom-${index}`)
      else out.push(`${stamp}info] line-${index} ${'x'.repeat(200)}`)
    }
    return `${out.join('\n')}\n`
  }

  it('10MB 级日志：节选 ≤64KB，且客户端段/主机段/异常/首尾都在', () => {
    const client = bigLog('app', 20000, 9000)
    const host = bigLog('host', 12000, 5000)
    const excerpt = buildDiagnosticExcerpt({
      client,
      host: { status: 'included', text: host, truncated: false },
    })
    expect(excerpt.bytes).toBeLessThanOrEqual(EXCERPT_BUDGET_BYTES)
    expect(excerpt.text).toContain('===== 客户端日志（节选）=====')
    expect(excerpt.text).toContain('===== 主机日志（节选）=====')
    expect(excerpt.text).toContain('boom-9000')
    expect(excerpt.text).toContain('boom-5000')
    expect(excerpt.text).toContain('line-0 ')
    expect(excerpt.text).toContain('line-19999 ')
    expect(excerpt.text).toContain('line-11999 ')
  })

  it('主机日志缺失：写原因且不超预算', () => {
    const excerpt = buildDiagnosticExcerpt({
      client: bigLog('app', 100, 50),
      host: { status: 'missing', reason: '运行时日志尚未生成' },
    })
    expect(excerpt.text).toContain('===== 主机日志 =====')
    expect(excerpt.text).toContain('运行时日志尚未生成')
    expect(excerpt.bytes).toBeLessThanOrEqual(EXCERPT_BUDGET_BYTES)
  })

  it('无主机端的端（web/桌面）不追加主机段', () => {
    const excerpt = buildDiagnosticExcerpt({
      client: bigLog('app', 100, 50),
      host: { status: 'unsupported' },
    })
    expect(excerpt.text).not.toContain('主机日志')
    expect(excerpt.bytes).toBeLessThanOrEqual(EXCERPT_BUDGET_BYTES)
  })
})

describe('appendHostSection', () => {
  it('追加主机段，截断写明「最近 5 MB」', () => {
    const text = appendHostSection('client body\n', {
      status: 'included',
      text: 'host line\n',
      truncated: true,
    })
    expect(text).toContain('client body')
    expect(text).toContain('===== 主机日志 =====')
    expect(text).toContain('host line')
    expect(text).toContain('最近 5 MB')
  })

  it('读不到主机日志时写明原因', () => {
    const text = appendHostSection('client body\n', { status: 'missing', reason: '读取失败' })
    expect(text).toContain('（主机日志读不到：读取失败）')
  })

  it('无主机端的端原样返回，不追加主机段', () => {
    expect(appendHostSection('client body\n', { status: 'unsupported' })).toBe('client body\n')
  })
})
