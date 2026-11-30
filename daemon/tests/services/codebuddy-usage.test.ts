import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createCodeBuddyUsageCollector,
  resolveCodeBuddyProjectsRoot,
} from '../../src/services/codebuddy-usage'

const RANGE = { since: '2026-11-24', until: '2026-11-30', timezone: 'Asia/Shanghai' }
const SESSION = '01a22a9d-eb6c-7224-9e9a-d1744dc9f180'
const roots: string[] = []

afterEach(() => {
  // Windows 上刚关闭的文件可能仍被短暂占用，删除要带重试。
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
})

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'codebuddy-usage-'))
  roots.push(root)
  return root
}

interface RawUsage {
  input: number
  output: number
  cacheRead?: number
}

function providerUsage(usage: RawUsage): Record<string, unknown> {
  const cacheRead = usage.cacheRead ?? 0
  return {
    requests: 1,
    inputTokens: usage.input,
    outputTokens: usage.output,
    totalTokens: usage.input + usage.output,
    inputTokensDetails: [{ cached_tokens: cacheRead }],
    outputTokensDetails: [{ reasoning_tokens: 0 }],
  }
}

function messageUsage(usage: RawUsage): Record<string, unknown> {
  return {
    input_tokens: usage.input,
    output_tokens: usage.output,
    total_tokens: usage.input + usage.output,
    cache_read_input_tokens: usage.cacheRead ?? 0,
  }
}

function record(
  id: string,
  timestamp: number,
  usage: RawUsage,
  type = 'function_call',
  model = 'hy4-preview',
): Record<string, unknown> {
  return {
    id,
    type,
    timestamp,
    sessionId: SESSION,
    providerData: { model, usage: providerUsage(usage) },
    message: { usage: messageUsage(usage) },
  }
}

function writeSession(
  root: string,
  project: string,
  sessionId: string,
  records: unknown[],
  options: { mtime?: Date } = {},
): string {
  const directory = join(root, project)
  mkdirSync(directory, { recursive: true })
  const file = join(directory, `${sessionId}.jsonl`)
  writeFileSync(file, records.map((item) => `${JSON.stringify(item)}\n`).join(''))
  const mtime = options.mtime ?? new Date('2026-11-29T10:00:00+08:00')
  utimesSync(file, mtime, mtime)
  return file
}

const AT = (iso: string): number => Date.parse(iso)

const canSimulateUnreadable = process.platform !== 'win32' && (process.getuid?.() ?? 1) !== 0

describe('codebuddy usage collector', () => {
  it('counts function_call and message records once each', async () => {
    const root = makeRoot()
    writeSession(root, 'project-a', SESSION, [
      record('r1', AT('2026-11-29T10:00:00+08:00'), { input: 33376, output: 68, cacheRead: 32896 }),
      record('r2', AT('2026-11-29T10:01:00+08:00'), { input: 1000, output: 100 }, 'message'),
    ])

    const collection = await createCodeBuddyUsageCollector({ projectsRoot: root })(RANGE)

    expect(collection.report.status).toBe('ok')
    expect(collection.report.totals).toMatchObject({
      inputTokens: 1480,
      outputTokens: 168,
      cacheReadTokens: 32896,
      cacheCreationTokens: 0,
      totalTokens: 34544,
    })
    expect(collection.report.totals.cacheHitRate).toBeCloseTo(32896 / (1480 + 32896))
    expect(collection.report.daily).toHaveLength(1)
    expect(collection.report.daily[0]).toMatchObject({ date: '2026-11-29' })
    expect(collection.report.models).toEqual([
      expect.objectContaining({ model: 'hy4-preview', totalTokens: 34544 }),
    ])
    expect(collection.sessions).toEqual([
      expect.objectContaining({ source: 'codebuddy', sessionId: SESSION, totalTokens: 34544 }),
    ])
  })

  it('dedupes records by record id across transcripts', async () => {
    const root = makeRoot()
    const duplicate = record('dup-1', AT('2026-11-29T10:00:00+08:00'), { input: 100, output: 10 })
    writeSession(root, 'project-a', SESSION, [duplicate])
    writeSession(root, 'project-b', SESSION, [duplicate])

    const collection = await createCodeBuddyUsageCollector({ projectsRoot: root })(RANGE)

    expect(collection.report.totals.totalTokens).toBe(110)
    expect(collection.warnings.join('\n')).toContain('重复记录')
  })

  it('counts model-usage records that only carry providerData.usage', async () => {
    const root = makeRoot()
    writeSession(root, 'project-a', SESSION, [
      {
        id: 'mock-1',
        type: 'model-usage',
        timestamp: AT('2026-11-29T10:00:00+08:00'),
        sessionId: SESSION,
        providerData: { model: 'mock', usage: providerUsage({ input: 1, output: 1 }) },
      },
    ])

    const collection = await createCodeBuddyUsageCollector({ projectsRoot: root })(RANGE)

    expect(collection.report.totals.totalTokens).toBe(2)
    expect(collection.report.models).toEqual([expect.objectContaining({ model: 'mock' })])
  })

  it('falls back to providerData.rawUsage when normalized usage is missing', async () => {
    const root = makeRoot()
    writeSession(root, 'project-a', SESSION, [
      {
        id: 'raw-1',
        type: 'message',
        timestamp: AT('2026-11-29T10:00:00+08:00'),
        sessionId: SESSION,
        providerData: {
          model: 'glm-5.3-flash',
          rawUsage: {
            prompt_tokens: 2000,
            completion_tokens: 100,
            total_tokens: 2100,
            prompt_tokens_details: { cached_tokens: 500 },
          },
        },
      },
    ])

    const collection = await createCodeBuddyUsageCollector({ projectsRoot: root })(RANGE)

    expect(collection.report.totals).toMatchObject({
      inputTokens: 1500,
      outputTokens: 100,
      cacheReadTokens: 500,
      totalTokens: 2100,
    })
  })

  it('skips records whose total does not match the normalized parts', async () => {
    const root = makeRoot()
    const broken = record('broken-1', AT('2026-11-29T10:00:00+08:00'), { input: 100, output: 10 })
    ;(broken.providerData as { usage: Record<string, unknown> }).usage.totalTokens = 999
    ;(broken.message as { usage: Record<string, unknown> }).usage.total_tokens = 999
    writeSession(root, 'project-a', SESSION, [broken])

    const collection = await createCodeBuddyUsageCollector({ projectsRoot: root })(RANGE)

    expect(collection.report.totals.totalTokens).toBe(0)
    expect(collection.warnings.join('\n')).toContain('不一致')
  })

  it('skips malformed lines and keeps parsing the rest', async () => {
    const root = makeRoot()
    const directory = join(root, 'project-a')
    mkdirSync(directory, { recursive: true })
    writeFileSync(
      join(directory, `${SESSION}.jsonl`),
      `not-json\n${JSON.stringify(
        record('ok-1', AT('2026-11-29T10:00:00+08:00'), { input: 100, output: 10 }),
      )}\n`,
    )

    const collection = await createCodeBuddyUsageCollector({ projectsRoot: root })(RANGE)

    expect(collection.report.totals.totalTokens).toBe(110)
    expect(collection.warnings.join('\n')).toContain('无法解析')
  })

  it('returns an empty collection when projects root does not exist', async () => {
    const collection = await createCodeBuddyUsageCollector({
      projectsRoot: join(makeRoot(), 'missing'),
    })(RANGE)

    expect(collection.report).toMatchObject({ source: 'codebuddy', status: 'ok' })
    expect(collection.report.totals.totalTokens).toBe(0)
    expect(collection.sessions).toEqual([])
  })

  it('skips records without usage (user messages and aborted calls) without warnings', async () => {
    const root = makeRoot()
    writeSession(root, 'project-a', SESSION, [
      { id: 'u1', type: 'message', timestamp: AT('2026-11-29T10:00:00+08:00') },
      {
        id: 'aborted-1',
        type: 'function_call',
        timestamp: AT('2026-11-29T10:00:30+08:00'),
        providerData: { model: 'hy4-preview' },
        status: 'incomplete',
      },
      record('ok-1', AT('2026-11-29T10:01:00+08:00'), { input: 100, output: 10 }),
    ])

    const collection = await createCodeBuddyUsageCollector({ projectsRoot: root })(RANGE)

    expect(collection.report.totals.totalTokens).toBe(110)
    expect(collection.warnings).toEqual([])
  })

  it('keeps zero-token records out of the model list', async () => {
    const root = makeRoot()
    writeSession(root, 'project-a', SESSION, [
      record('zero-1', AT('2026-11-29T10:00:00+08:00'), { input: 0, output: 0 }, 'model-usage'),
      record('ok-1', AT('2026-11-29T10:01:00+08:00'), { input: 100, output: 10 }),
    ])

    const collection = await createCodeBuddyUsageCollector({ projectsRoot: root })(RANGE)

    expect(collection.report.totals.totalTokens).toBe(110)
    expect(collection.report.models).toEqual([
      expect.objectContaining({ model: 'hy4-preview', totalTokens: 110 }),
    ])
    // 0 token 不是异常，不该出现「不一致」告警。
    expect(collection.warnings).toEqual([])
  })

  it('warns when total is zero but other usage fields are not', async () => {
    const root = makeRoot()
    const broken = record('bad-zero', AT('2026-11-29T10:00:00+08:00'), { input: 100, output: 0 })
    ;(broken.providerData as { usage: Record<string, unknown> }).usage.totalTokens = 0
    ;(broken.message as { usage: Record<string, unknown> }).usage.total_tokens = 0
    writeSession(root, 'project-a', SESSION, [broken])

    const collection = await createCodeBuddyUsageCollector({ projectsRoot: root })(RANGE)

    expect(collection.report.totals.totalTokens).toBe(0)
    expect(collection.report.models).toEqual([])
    expect(collection.warnings.join('\n')).toContain('不一致')
  })

  // chmod 在 Windows 上是 no-op，root 也不受权限位限制；这类权限场景只在 POSIX 非 root 下验证。
  it.skipIf(!canSimulateUnreadable)('rejects when the projects root cannot be read', async () => {
    const projectsRoot = join(makeRoot(), 'projects')
    mkdirSync(projectsRoot)
    chmodSync(projectsRoot, 0o000)
    try {
      await expect(createCodeBuddyUsageCollector({ projectsRoot })(RANGE)).rejects.toThrow()
    } finally {
      chmodSync(projectsRoot, 0o755)
    }
  })

  it('resolves the root from CODEBUDDY_CONFIG_DIR in the login environment', async () => {
    const base = makeRoot()
    const projectsRoot = join(base, 'projects')
    writeSession(projectsRoot, 'project-a', SESSION, [
      record('env-1', AT('2026-11-29T10:00:00+08:00'), { input: 100, output: 10 }),
    ])

    const collection = await createCodeBuddyUsageCollector({
      getEnvironment: async () => ({ CODEBUDDY_CONFIG_DIR: base, HOME: '/nonexistent' }),
    })(RANGE)

    expect(collection.report.totals.totalTokens).toBe(110)
  })

  it('filters records outside the report window', async () => {
    const root = makeRoot()
    writeSession(root, 'project-a', SESSION, [
      record('old', AT('2026-11-20T10:00:00+08:00'), { input: 100, output: 10 }),
    ])

    const collection = await createCodeBuddyUsageCollector({ projectsRoot: root })(RANGE)

    expect(collection.report.totals.totalTokens).toBe(0)
  })
})

describe('resolveCodeBuddyProjectsRoot', () => {
  it('prefers CODEBUDDY_CONFIG_DIR', () => {
    expect(
      resolveCodeBuddyProjectsRoot({ CODEBUDDY_CONFIG_DIR: '/data/codebuddy', HOME: '/home/u' }),
    ).toBe(join('/data/codebuddy', 'projects'))
  })

  it('falls back to ~/.codebuddy', () => {
    expect(resolveCodeBuddyProjectsRoot({ HOME: '/home/u' })).toBe(
      join('/home/u', '.codebuddy', 'projects'),
    )
  })

  it('uses USERPROFILE on Windows', () => {
    expect(resolveCodeBuddyProjectsRoot({ USERPROFILE: 'C:\\Users\\u' })).toBe(
      join('C:\\Users\\u', '.codebuddy', 'projects'),
    )
  })
})
