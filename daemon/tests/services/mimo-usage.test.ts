import { Database } from 'bun:sqlite'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createMimoUsageCollector,
  resolveMimoDatabasePath,
  resolveMimoDataDir,
} from '../../src/services/mimo-usage'

const RANGE = { since: '2026-11-24', until: '2026-11-30', timezone: 'Asia/Shanghai' }
const SESSION = 'ses_ffe5dd55743c1ffexdq2sb82wk'
const roots: string[] = []

afterEach(async () => {
  // Windows 上刚关闭的 SQLite 文件可能仍被短暂占用，删除要带重试。
  for (const root of roots.splice(0)) await removeTempDir(root)
})

async function removeTempDir(path: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(path, { recursive: true, force: true })
      return
    } catch (error) {
      if (attempt >= 20)
        throw error
        // bun:sqlite 的句柄在 Windows 上要等 GC 才彻底放掉，先强制回收再重试。
      ;(globalThis as { Bun?: { gc?: (force: boolean) => void } }).Bun?.gc?.(true)
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
}

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'mimocode-usage-'))
  roots.push(root)
  return root
}

interface MessageFixture {
  id: string
  sessionId?: string
  timeCreated: number
  data: Record<string, unknown>
}

function assistant(
  id: string,
  timeCreated: number,
  tokens: Record<string, unknown>,
  model = 'mimo-v2.5-pro',
): MessageFixture {
  return {
    id,
    sessionId: SESSION,
    timeCreated,
    data: { role: 'assistant', modelID: model, time: { created: timeCreated }, tokens },
  }
}

function writeDatabase(path: string, messages: MessageFixture[]): void {
  const database = new Database(path)
  try {
    database.run(
      'CREATE TABLE message (id TEXT PRIMARY KEY NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL)',
    )
    const insert = database.prepare(
      'INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)',
    )
    for (const message of messages) {
      insert.run(
        message.id,
        message.sessionId ?? SESSION,
        message.timeCreated,
        JSON.stringify(message.data),
      )
    }
  } finally {
    database.close()
  }
}

const AT = (iso: string): number => Date.parse(iso)

const canSimulateUnreadable = process.platform !== 'win32' && (process.getuid?.() ?? 1) !== 0
const TOKENS = { input: 738, output: 269, reasoning: 0, cache: { read: 70912, write: 0 } }

describe('mimocode usage collector', () => {
  it('aggregates assistant message tokens and ignores other roles', async () => {
    const databasePath = join(makeRoot(), 'mimocode.db')
    writeDatabase(databasePath, [
      assistant('m1', AT('2026-11-29T10:00:00+08:00'), TOKENS),
      {
        id: 'u1',
        timeCreated: AT('2026-11-29T10:01:00+08:00'),
        data: { role: 'user', time: { created: AT('2026-11-29T10:01:00+08:00') } },
      },
    ])

    const collection = await createMimoUsageCollector({ databasePath })(RANGE)

    expect(collection.report).toMatchObject({
      source: 'mimocode',
      status: 'ok',
      totals: {
        inputTokens: 738,
        outputTokens: 269,
        cacheReadTokens: 70912,
        cacheCreationTokens: 0,
        totalTokens: 71919,
      },
    })
    expect(collection.report.daily).toEqual([
      expect.objectContaining({ date: '2026-11-29', totalTokens: 71919 }),
    ])
    expect(collection.report.models).toEqual([
      expect.objectContaining({ model: 'mimo-v2.5-pro', totalTokens: 71919 }),
    ])
    expect(collection.sessions).toEqual([
      expect.objectContaining({ source: 'mimocode', sessionId: SESSION, totalTokens: 71919 }),
    ])
  })

  it('returns an empty collection when the database is missing', async () => {
    const collection = await createMimoUsageCollector({
      databasePath: join(makeRoot(), 'missing.db'),
    })(RANGE)

    expect(collection.report.totals.totalTokens).toBe(0)
    expect(collection.sessions).toEqual([])
  })

  it('rejects when the database path is a directory', async () => {
    const directory = makeRoot()
    await expect(createMimoUsageCollector({ databasePath: directory })(RANGE)).rejects.toThrow(
      '打不开',
    )
  })

  it('rejects when the message table is missing', async () => {
    const databasePath = join(makeRoot(), 'empty.db')
    const database = new Database(databasePath)
    database.close()

    await expect(createMimoUsageCollector({ databasePath })(RANGE)).rejects.toThrow(
      '读取 message 表失败',
    )
  })

  it('filters messages outside the report window', async () => {
    const databasePath = join(makeRoot(), 'mimocode.db')
    writeDatabase(databasePath, [assistant('old', AT('2026-11-20T10:00:00+08:00'), TOKENS)])

    const collection = await createMimoUsageCollector({ databasePath })(RANGE)

    expect(collection.report.totals.totalTokens).toBe(0)
  })

  it('skips zero-token assistant messages such as <synthetic> placeholders', async () => {
    const databasePath = join(makeRoot(), 'mimocode.db')
    writeDatabase(databasePath, [
      assistant('s1', AT('2026-11-29T09:59:00+08:00'), { input: 0, output: 0 }, '<synthetic>'),
      assistant('m1', AT('2026-11-29T10:00:00+08:00'), TOKENS),
    ])

    const collection = await createMimoUsageCollector({ databasePath })(RANGE)

    expect(collection.report.totals.totalTokens).toBe(71919)
    expect(collection.report.models).toEqual([
      expect.objectContaining({ model: 'mimo-v2.5-pro', totalTokens: 71919 }),
    ])
  })

  it('warns when an assistant message has no tokens', async () => {
    const databasePath = join(makeRoot(), 'mimocode.db')
    writeDatabase(databasePath, [
      {
        id: 'broken',
        timeCreated: AT('2026-11-29T10:00:00+08:00'),
        data: {
          role: 'assistant',
          modelID: 'mimo-v2.5-pro',
          time: { created: AT('2026-11-29T10:00:00+08:00') },
        },
      },
    ])

    const collection = await createMimoUsageCollector({ databasePath })(RANGE)

    expect(collection.report.totals.totalTokens).toBe(0)
    expect(collection.warnings.join('\n')).toContain('缺少 tokens')
  })

  // chmod 在 Windows 上是 no-op，root 也不受权限位限制；这类权限场景只在 POSIX 非 root 下验证。
  it.skipIf(!canSimulateUnreadable)('rejects when the data directory cannot be read', async () => {
    const xdg = makeRoot()
    const dataDir = join(xdg, 'mimocode')
    mkdirSync(dataDir)
    chmodSync(dataDir, 0o000)
    try {
      await expect(
        createMimoUsageCollector({ getEnvironment: async () => ({ XDG_DATA_HOME: xdg }) })(RANGE),
      ).rejects.toThrow()
    } finally {
      chmodSync(dataDir, 0o755)
    }
  })

  it.skipIf(!canSimulateUnreadable)('rejects when the database file cannot be read', async () => {
    const databasePath = join(makeRoot(), 'mimocode.db')
    writeDatabase(databasePath, [assistant('m1', AT('2026-11-29T10:00:00+08:00'), TOKENS)])
    chmodSync(databasePath, 0o000)
    try {
      await expect(createMimoUsageCollector({ databasePath })(RANGE)).rejects.toThrow('打不开')
    } finally {
      chmodSync(databasePath, 0o644)
    }
  })

  it('resolves MIMOCODE_DB as an absolute path', async () => {
    const databasePath = join(makeRoot(), 'custom.db')
    writeDatabase(databasePath, [assistant('m1', AT('2026-11-29T10:00:00+08:00'), TOKENS)])

    const collection = await createMimoUsageCollector({
      getEnvironment: async () => ({ MIMOCODE_DB: databasePath, HOME: '/nonexistent' }),
    })(RANGE)

    expect(collection.report.totals.totalTokens).toBe(71919)
  })

  it('resolves a relative MIMOCODE_DB under XDG_DATA_HOME', async () => {
    const xdg = makeRoot()
    const dataDir = join(xdg, 'mimocode')
    mkdirSync(dataDir, { recursive: true })
    writeDatabase(join(dataDir, 'custom.db'), [
      assistant('m1', AT('2026-11-29T10:00:00+08:00'), TOKENS),
    ])

    const collection = await createMimoUsageCollector({
      getEnvironment: async () => ({ MIMOCODE_DB: 'custom.db', XDG_DATA_HOME: xdg }),
    })(RANGE)

    expect(collection.report.totals.totalTokens).toBe(71919)
  })

  it('resolves MIMOCODE_HOME/data', async () => {
    const home = makeRoot()
    const dataDir = join(home, 'data')
    mkdirSync(dataDir, { recursive: true })
    writeDatabase(join(dataDir, 'mimocode.db'), [
      assistant('m1', AT('2026-11-29T10:00:00+08:00'), TOKENS),
    ])

    const collection = await createMimoUsageCollector({
      getEnvironment: async () => ({ MIMOCODE_HOME: home, HOME: '/nonexistent' }),
    })(RANGE)

    expect(collection.report.totals.totalTokens).toBe(71919)
  })

  it('rejects a relative MIMOCODE_HOME', async () => {
    await expect(
      createMimoUsageCollector({
        getEnvironment: async () => ({ MIMOCODE_HOME: 'relative/path', HOME: '/nonexistent' }),
      })(RANGE),
    ).rejects.toThrow('MIMOCODE_HOME 必须是绝对路径')
  })

  it('falls back to a channel database when mimocode.db is absent', async () => {
    const xdg = makeRoot()
    const dataDir = join(xdg, 'mimocode')
    mkdirSync(dataDir, { recursive: true })
    writeDatabase(join(dataDir, 'mimocode-dev.db'), [
      assistant('m1', AT('2026-11-29T10:00:00+08:00'), TOKENS),
    ])

    const collection = await createMimoUsageCollector({
      getEnvironment: async () => ({ XDG_DATA_HOME: xdg }),
    })(RANGE)

    expect(collection.report.totals.totalTokens).toBe(71919)
  })

  it('uses the newest channel database and warns when several exist', async () => {
    const xdg = makeRoot()
    const dataDir = join(xdg, 'mimocode')
    mkdirSync(dataDir, { recursive: true })
    const devPath = join(dataDir, 'mimocode-dev.db')
    const canaryPath = join(dataDir, 'mimocode-canary.db')
    writeDatabase(devPath, [assistant('dev', AT('2026-11-29T10:00:00+08:00'), TOKENS)])
    writeDatabase(canaryPath, [
      assistant('canary', AT('2026-11-29T11:00:00+08:00'), {
        input: 1,
        output: 1,
        cache: { read: 0, write: 0 },
      }),
    ])
    utimesSync(
      devPath,
      new Date('2026-11-29T10:00:00+08:00'),
      new Date('2026-11-29T10:00:00+08:00'),
    )
    utimesSync(
      canaryPath,
      new Date('2026-11-29T11:00:00+08:00'),
      new Date('2026-11-29T11:00:00+08:00'),
    )

    const collection = await createMimoUsageCollector({
      getEnvironment: async () => ({ XDG_DATA_HOME: xdg }),
    })(RANGE)

    expect(collection.report.totals.totalTokens).toBe(2)
    expect(collection.warnings.join('\n')).toContain('channel 数据库')
  })
})

describe('mimo path resolution', () => {
  it('prefers MIMOCODE_HOME/data', () => {
    expect(resolveMimoDataDir({ MIMOCODE_HOME: '/opt/mimo', HOME: '/home/u' })).toBe(
      join('/opt/mimo', 'data'),
    )
  })

  it('prefers XDG_DATA_HOME/mimocode', () => {
    expect(resolveMimoDataDir({ XDG_DATA_HOME: '/xdg', HOME: '/home/u' })).toBe(
      join('/xdg', 'mimocode'),
    )
  })

  it('defaults to ~/.local/share/mimocode', () => {
    expect(resolveMimoDataDir({ HOME: '/home/u' })).toBe(
      join('/home/u', '.local', 'share', 'mimocode'),
    )
  })

  it('treats :memory: as no data', () => {
    expect(resolveMimoDatabasePath({ MIMOCODE_DB: ':memory:', HOME: '/home/u' })).toEqual({
      path: null,
    })
  })
})
