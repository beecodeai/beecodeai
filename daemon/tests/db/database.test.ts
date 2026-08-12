/**
 * database.ts 初始化逻辑测试
 *
 * 覆盖：
 * - 新库：从空文件初始化，建出全部 5 张业务表 + baseline 记录
 * - 旧库：检测到 agents 表则标记 baseline 已应用、跳过建表、保留已有数据
 * - 幂等：重复初始化不重复插入、不报错
 *
 * 设计原则：
 * - 测试数据库的表结构必须与生产库完全同步
 * - 使用 baseline migration 文件创建旧库（而不是手动写 SQL）
 * - 当 baseline migration 变化时，测试自动同步
 */

import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const DB_PATH_ENV = 'BEECODEAI_DB_PATH'
const MIGRATIONS_DIR = join(process.cwd(), 'drizzle')

/**
 * 读取 baseline migration 文件并执行
 * 这样表结构与 baseline 完全一致，无需手动维护
 */
function execBaselineMigration(sqlite: Database.Database): void {
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf-8'))
  const baselineTag = journal.entries[0].tag
  const baselineSql = readFileSync(join(MIGRATIONS_DIR, `${baselineTag}.sql`), 'utf-8')
  sqlite.exec(baselineSql)
}

function computeBaselineHash(): string {
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf-8'))
  const baselineTag = journal.entries[0].tag
  const sql = readFileSync(join(MIGRATIONS_DIR, `${baselineTag}.sql`), 'utf-8')
  return createHash('sha256').update(sql).digest('hex')
}

function readMigrationSql(tag: string): string {
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf-8'))
  expect(journal.entries.some((entry: { tag: string }) => entry.tag === tag)).toBe(true)
  return readFileSync(join(MIGRATIONS_DIR, `${tag}.sql`), 'utf-8')
}

function prepareDatabaseBeforeMigration(path: string, migrationTag: string): Database.Database {
  const sqlite = new Database(path)
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf-8')) as {
    entries: Array<{ tag: string }>
  }
  const migrationIndex = journal.entries.findIndex((entry) => entry.tag === migrationTag)
  expect(migrationIndex).toBeGreaterThan(0)
  for (const entry of journal.entries.slice(0, migrationIndex)) {
    sqlite.exec(readMigrationSql(entry.tag))
  }
  return sqlite
}

function readTableNames(sqlite: Database.Database): string[] {
  return sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != '__drizzle_migrations' ORDER BY name",
    )
    .all()
    .map((r: { name: string }) => r.name)
}

describe('database initialization', () => {
  let tmpDir: string
  let tmpDbPath: string
  let prevEnv: string | undefined
  let databaseModule: typeof import('../../src/db/database.js')

  beforeEach(async () => {
    vi.resetModules()
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-db-'))
    tmpDbPath = join(tmpDir, 'test.db')
    prevEnv = process.env[DB_PATH_ENV]
    process.env[DB_PATH_ENV] = tmpDbPath
    databaseModule = await import('../../src/db/database.js')
  })

  afterEach(() => {
    databaseModule.closeDatabase()
    if (prevEnv === undefined) delete process.env[DB_PATH_ENV]
    else process.env[DB_PATH_ENV] = prevEnv
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('新库：从空文件初始化，建出全部 13 张业务表', () => {
    const db = databaseModule.getDatabase()
    const sqlite = db.$client as unknown as Database.Database
    expect(readTableNames(sqlite)).toEqual([
      'agent_memories',
      'agents',
      'collections',
      'credential_files',
      'credentials',
      'model_providers',
      'pull_requests',
      'repos',
      'session_checkpoints',
      'sessions',
      'stages',
      'task_events',
      'tasks',
    ])
  })

  it('agent_memories 使用自增 ID，并保存 Agent 当前记忆所需字段', () => {
    const db = databaseModule.getDatabase()
    const sqlite = db.$client as unknown as Database.Database
    const columns = sqlite.prepare('PRAGMA table_info(agent_memories)').all() as Array<{
      name: string
      type: string
      notnull: number
      pk: number
    }>

    expect(columns.map((column) => column.name)).toEqual([
      'id',
      'agent_id',
      'content',
      'maintained_by',
      'created_task_id',
      'last_used_task_id',
      'last_activated_at',
      'created_at',
      'updated_at',
      'deleted_at',
    ])
    expect(columns.find((column) => column.name === 'id')).toMatchObject({
      type: 'INTEGER',
      pk: 1,
    })
    expect(columns.find((column) => column.name === 'agent_id')?.notnull).toBe(1)
    expect(columns.find((column) => column.name === 'content')?.notnull).toBe(1)
    expect(columns.find((column) => column.name === 'maintained_by')?.notnull).toBe(1)
    expect(columns.find((column) => column.name === 'deleted_at')?.notnull).toBe(0)

    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='agent_memories'")
      .all()
      .map((row: { name: string }) => row.name)
      .sort()
    expect(indexes).toEqual([
      'idx_agent_memories_agent_current_activity',
      'idx_agent_memories_agent_forgotten',
    ])
  })

  it('pull_requests 使用数字主键并以 canonical_url 作唯一身份', () => {
    const db = databaseModule.getDatabase()
    const sqlite = db.$client as unknown as Database.Database
    const columns = sqlite.prepare('PRAGMA table_info(pull_requests)').all() as Array<{
      name: string
      type: string
      notnull: number
      pk: number
    }>

    expect(columns.map((column) => column.name)).toEqual([
      'id',
      'canonical_url',
      'platform',
      'host',
      'repository_path',
      'number',
      'title',
      'state',
      'author',
      'is_draft',
      'head_label',
      'base_label',
      'merge_state',
      'platform_updated_at',
      'created_at',
      'last_refreshed_at',
    ])
    expect(columns.find((column) => column.name === 'id')).toMatchObject({
      type: 'INTEGER',
      pk: 1,
    })
    expect(columns.find((column) => column.name === 'author')?.notnull).toBe(0)

    const indexes = sqlite
      .prepare(
        "SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='pull_requests'",
      )
      .all() as Array<{ name: string; sql: string }>
    expect(indexes).toEqual([
      expect.objectContaining({
        name: 'idx_pull_requests_canonical_url',
        sql: expect.stringContaining('UNIQUE INDEX'),
      }),
    ])
  })

  it('新库：__drizzle_migrations 记录 baseline，hash 与 sql 文件一致', () => {
    const db = databaseModule.getDatabase()
    const sqlite = db.$client as unknown as Database.Database
    const rows = sqlite
      .prepare('SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at')
      .all() as Array<{ hash: string; created_at: number }>
    // 新库有 baseline + 当前 journal 中的全部 migration 记录。
    const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf-8'))
    expect(rows).toHaveLength(journal.entries.length)
    expect(rows[0].hash).toBe(computeBaselineHash())
  })

  it('0034 为存量成员回填 executor 与 reviewer 快照', () => {
    const sqlite = new Database(':memory:')
    sqlite.exec(`
      CREATE TABLE tasks (id TEXT PRIMARY KEY, agent_ids TEXT NOT NULL, paused_agent_ids TEXT NOT NULL);
      CREATE TABLE task_events (id INTEGER PRIMARY KEY);
      INSERT INTO tasks VALUES
        ('two-active', '["a","b"]', '[]'),
        ('one-paused', '[]', '["c"]'),
        ('active-and-paused', '["d"]', '["e"]'),
        ('empty', '[]', '[]');
    `)

    sqlite.exec(readMigrationSql('0034_dark_monster_badoon'))

    expect(
      sqlite
        .prepare('SELECT id, executor_agent_id, reviewer_agent_id FROM tasks ORDER BY id')
        .all(),
    ).toEqual([
      { id: 'active-and-paused', executor_agent_id: 'd', reviewer_agent_id: 'e' },
      { id: 'empty', executor_agent_id: null, reviewer_agent_id: null },
      { id: 'one-paused', executor_agent_id: 'c', reviewer_agent_id: 'c' },
      { id: 'two-active', executor_agent_id: 'a', reviewer_agent_id: 'b' },
    ])
    sqlite.close()
  })

  it('凭证迁移重命名表和关联列且保留已有值', () => {
    const sqlite = new Database(':memory:')
    sqlite.exec(`
      CREATE TABLE data_sources (id text PRIMARY KEY, name text NOT NULL);
      CREATE TABLE repos (id text PRIMARY KEY, data_source_ids text NOT NULL);
      CREATE TABLE tasks (id text PRIMARY KEY, data_source_ids text NOT NULL);
    `)
    sqlite.prepare('INSERT INTO data_sources (id, name) VALUES (?, ?)').run('erp-prod', 'ERP 生产')
    sqlite
      .prepare('INSERT INTO repos (id, data_source_ids) VALUES (?, ?)')
      .run('erp', '["erp-prod"]')
    sqlite
      .prepare('INSERT INTO tasks (id, data_source_ids) VALUES (?, ?)')
      .run('erp_1', '["erp-prod"]')

    sqlite.exec(readMigrationSql('0032_condemned_meggan'))

    expect(sqlite.prepare('SELECT name FROM credentials WHERE id = ?').get('erp-prod')).toEqual({
      name: 'ERP 生产',
    })
    expect(sqlite.prepare('SELECT credential_ids FROM repos WHERE id = ?').get('erp')).toEqual({
      credential_ids: '["erp-prod"]',
    })
    expect(sqlite.prepare('SELECT credential_ids FROM tasks WHERE id = ?').get('erp_1')).toEqual({
      credential_ids: '["erp-prod"]',
    })
    sqlite.close()
  })

  it('0036 增加 credential_files 表且不触碰已有 credentials.env_text', () => {
    // 应用 0036 之前的全部迁移，模拟生产旧库（credentials 表经 0028 创建、0032 重命名而来）
    const sqlite = new Database(':memory:')
    const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf-8'))
    const tags = journal.entries.map((e: { tag: string }) => e.tag)
    const migrationIndex = tags.indexOf('0036_aberrant_avengers')
    expect(migrationIndex).toBeGreaterThan(0)
    for (const tag of tags.slice(0, migrationIndex)) {
      sqlite.exec(readMigrationSql(tag))
    }
    // 插入带明文的旧 env credential
    sqlite
      .prepare(
        "INSERT INTO credentials (id, name, description, instructions, env_text, created_at, updated_at) VALUES ('legacy', '旧凭证', '', '', 'SECRET_ENV_VALUE', 1, 1)",
      )
      .run()

    // 应用 0036 迁移
    sqlite.exec(readMigrationSql('0036_aberrant_avengers'))

    // credential_files 表创建且索引存在
    expect(readTableNames(sqlite)).toContain('credential_files')
    const indexes = sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='credential_files' ORDER BY name",
      )
      .all() as Array<{ name: string }>
    expect(indexes.map((i) => i.name)).toEqual([
      'idx_credential_files_credential_id',
      'idx_credential_files_credential_id_name',
    ])

    // 已有 env_text 明文不被迁移触碰
    expect(sqlite.prepare('SELECT env_text FROM credentials WHERE id = ?').get('legacy')).toEqual({
      env_text: 'SECRET_ENV_VALUE',
    })

    // 新表可正常插入与查询
    sqlite
      .prepare(
        'INSERT INTO credential_files (credential_id, name, content, content_encoding, size_bytes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('legacy', 'sa.json', '{"a":1}', 'utf8', 7, 1, 1)
    expect(
      sqlite.prepare('SELECT name FROM credential_files WHERE credential_id = ?').all('legacy'),
    ).toEqual([{ name: 'sa.json' }])

    sqlite.close()
  })

  it('0044 migration 将历史 request-revision workflow action 一次性改为 rediscuss', () => {
    const sqlite = new Database(':memory:')
    const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf-8'))
    const tags = journal.entries.map((entry: { tag: string }) => entry.tag)
    const migrationTag = '0044_replace_request_revision'
    const migrationIndex = tags.indexOf(migrationTag)
    expect(migrationIndex).toBeGreaterThan(0)

    for (const tag of tags.slice(0, migrationIndex)) sqlite.exec(readMigrationSql(tag))
    sqlite
      .prepare(
        'INSERT INTO task_events (task_id, type, author_type, created_at, workflow_action) VALUES (?, ?, ?, ?, ?)',
      )
      .run('repo_1', 'workflow_action', 'human', 1, 'request-revision')

    const migrationSql = readMigrationSql(migrationTag)
    sqlite.exec(migrationSql)

    expect(
      sqlite.prepare('SELECT workflow_action FROM task_events WHERE task_id = ?').get('repo_1'),
    ).toEqual({ workflow_action: 'rediscuss' })
    expect(migrationSql).toContain("SET `workflow_action` = 'rediscuss'")
    expect(migrationSql).toContain("WHERE `workflow_action` = 'request-revision'")
    sqlite.close()
  })

  it('旧库：检测到 agents 表则跳过 baseline，保留已有数据', () => {
    // 用 baseline migration 创建旧库（表结构与 baseline 完全一致）
    const sqlite = new Database(tmpDbPath)
    execBaselineMigration(sqlite)

    // baseline 的 agents 表有 display_name 列
    sqlite
      .prepare(
        'INSERT INTO agents (id, display_name, provider_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run('a1', 'old-agent', 'test-provider', 1781000000000, 1781000000000)
    sqlite.close()

    expect(() => databaseModule.getDatabase()).not.toThrow()

    const db = databaseModule.getDatabase()
    const sqlite2 = db.$client as unknown as Database.Database
    const agent = sqlite2.prepare('SELECT display_name FROM agents WHERE id = ?').get('a1') as {
      display_name: string
    }
    expect(agent.display_name).toBe('old-agent')
  })

  it('旧库：baseline 被标记为已应用（hash 与新库一致）', () => {
    // 用 baseline migration 创建旧库
    const sqlite = new Database(tmpDbPath)
    execBaselineMigration(sqlite)
    sqlite.close()

    const db = databaseModule.getDatabase()
    const sqlite2 = db.$client as unknown as Database.Database
    const rows = sqlite2
      .prepare('SELECT hash FROM __drizzle_migrations WHERE hash = ?')
      .all(computeBaselineHash()) as Array<{ hash: string }>
    expect(rows).toHaveLength(1)
  })

  it('幂等：重复初始化不重复插入 baseline 记录、不报错', () => {
    // 用 baseline migration 创建旧库
    const sqlite = new Database(tmpDbPath)
    execBaselineMigration(sqlite)
    sqlite.close()

    databaseModule.getDatabase()
    databaseModule.closeDatabase()
    expect(() => databaseModule.getDatabase()).not.toThrow()

    const db = databaseModule.getDatabase()
    const sqlite2 = db.$client as unknown as Database.Database
    const row = sqlite2
      .prepare('SELECT COUNT(*) as c FROM __drizzle_migrations WHERE hash = ?')
      .get(computeBaselineHash()) as { c: number }
    expect(row.c).toBe(1)
  })

  it('生产升级：__drizzle_migrations 已有旧记录，插入新 baseline 后不重复执行、不冲突', () => {
    // 用 baseline migration 创建旧库 + 模拟旧的 __drizzle_migrations 记录
    const sqlite = new Database(tmpDbPath)
    execBaselineMigration(sqlite)

    // 模拟旧的 __drizzle_migrations 记录（含字面量 '0000_baseline'）
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS __drizzle_migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      INSERT INTO __drizzle_migrations (hash, created_at) VALUES
        ('aff0ddb0_old_baseline_hash', 1781081816521),
        ('0000_baseline', 1781278387469);
    `)
    sqlite.close()

    expect(() => databaseModule.getDatabase()).not.toThrow()

    const db = databaseModule.getDatabase()
    const sqlite2 = db.$client as unknown as Database.Database

    // 新 baseline 被标记为已应用
    const baselineRow = sqlite2
      .prepare('SELECT COUNT(*) as c FROM __drizzle_migrations WHERE hash = ?')
      .get(computeBaselineHash()) as { c: number }
    expect(baselineRow.c).toBe(1)

    // 旧记录保留（没被删除）
    const oldRow = sqlite2
      .prepare("SELECT COUNT(*) as c FROM __drizzle_migrations WHERE hash = '0000_baseline'")
      .get() as { c: number }
    expect(oldRow.c).toBe(1)

    // agents 表的旧数据保留（baseline 没重建）
  })

  it('迁移 external Agent 到 runtime_type 并原样保留脚本，不创建 Session', () => {
    const sqlite = prepareDatabaseBeforeMigration(tmpDbPath, '0043_rare_jetstream')
    const script = 'await fetch("https://example.com/路径", { body: "\u0000" })'
    sqlite
      .prepare(
        `INSERT INTO agents (id, display_name, provider_id, builtin_model, description, runtime_type, message_delivery_mode, message_delivery_script, created_at, updated_at)
         VALUES (?, '', '', '', '', '', 'external', ?, 1, 1), (?, '', 'provider', '', '', 'claude', NULL, NULL, 1, 1)`,
      )
      .run('external', script, 'local')
    sqlite.exec(readMigrationSql('0043_rare_jetstream'))

    const columns = sqlite.prepare('PRAGMA table_info(agents)').all() as Array<{ name: string }>
    expect(columns.map((column) => column.name)).not.toContain('message_delivery_mode')
    expect(
      sqlite
        .prepare(
          'SELECT runtime_type, hex(message_delivery_script) AS script_hex FROM agents WHERE id = ?',
        )
        .get('external'),
    ).toEqual({
      runtime_type: 'external',
      script_hex: Buffer.from(script).toString('hex').toUpperCase(),
    })
    expect(
      sqlite.prepare('SELECT runtime_type, provider_id FROM agents WHERE id = ?').get('local'),
    ).toEqual({ runtime_type: 'claude', provider_id: 'provider' })
    expect(
      sqlite.prepare('SELECT COUNT(*) AS count FROM sessions WHERE agent_id = ?').get('external'),
    ).toEqual({ count: 0 })
    sqlite.close()
  })

  it('拒绝迁移未知的历史 message_delivery_mode', () => {
    const sqlite = prepareDatabaseBeforeMigration(tmpDbPath, '0043_rare_jetstream')
    sqlite
      .prepare(
        `INSERT INTO agents (id, display_name, provider_id, builtin_model, description, runtime_type, message_delivery_mode, created_at, updated_at)
         VALUES ('mystery', '', '', '', '', '', 'mystery', 1, 1)`,
      )
      .run()
    expect(() => sqlite.exec(readMigrationSql('0043_rare_jetstream'))).toThrow(
      /known_message_delivery_mode/,
    )
    expect(sqlite.prepare('SELECT runtime_type FROM agents WHERE id = ?').get('mystery')).toEqual({
      runtime_type: '',
    })
    sqlite.close()
  })
})
