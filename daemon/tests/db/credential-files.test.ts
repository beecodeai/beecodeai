/**
 * credential_files 数据库层测试
 *
 * 覆盖：create/update 带文件快照、按 name 快照替换（新增/更新/删除）、
 * 公开元数据与私有完整内容分离、级联删除、unique 约束。
 * 使用纯 fixture 内容，不包含真实 secret。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const DB_PATH_ENV = 'BEECODEAI_DB_PATH'

describe('credential files CRUD', () => {
  let tmpDir: string
  let tmpDbPath: string
  let prevEnv: string | undefined
  let dbModule: typeof import('../../src/db/database.js')
  let dsModule: typeof import('../../src/db/credentials.js')

  beforeEach(async () => {
    vi.resetModules()
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-dsf-'))
    tmpDbPath = join(tmpDir, 'test.db')
    prevEnv = process.env[DB_PATH_ENV]
    process.env[DB_PATH_ENV] = tmpDbPath
    dbModule = await import('../../src/db/database.js')
    dsModule = await import('../../src/db/credentials.js')
  })

  afterEach(() => {
    dbModule.closeDatabase()
    if (prevEnv === undefined) delete process.env[DB_PATH_ENV]
    else process.env[DB_PATH_ENV] = prevEnv
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('createCredential 无 files 时不产生文件行', () => {
    const db = dbModule.getDatabase()
    dsModule.createCredential(db, { id: 'plain' })
    expect(dsModule.listCredentialFiles(db, 'plain')).toEqual([])
    expect(dsModule.listCredentialFileMeta(db, 'plain')).toEqual([])
  })

  it('createCredential 带 files 创建文件行', () => {
    const db = dbModule.getDatabase()
    dsModule.createCredential(db, {
      id: 'files-cred',
      name: '文件凭据',
      env_text: 'API_TOKEN=abc',
      files: [
        { name: 'sa.json', content: '{"a":1}', contentEncoding: 'utf8', sizeBytes: 7 },
        {
          name: 'bin.dat',
          content: Buffer.from([1, 2, 3]).toString('base64'),
          contentEncoding: 'base64',
          sizeBytes: 3,
        },
      ],
    })

    const rows = dsModule.listCredentialFiles(db, 'files-cred')
    expect(rows).toHaveLength(2)
    const sa = rows.find((r) => r.name === 'sa.json')!
    expect(sa.content).toBe('{"a":1}')
    expect(sa.content_encoding).toBe('utf8')
    expect(sa.size_bytes).toBe(7)
    const bin = rows.find((r) => r.name === 'bin.dat')!
    expect(bin.content).toBe(Buffer.from([1, 2, 3]).toString('base64'))
    expect(bin.content_encoding).toBe('base64')
    expect(bin.size_bytes).toBe(3)
  })

  it('listCredentialFileMeta 不返回 content', () => {
    const db = dbModule.getDatabase()
    dsModule.createCredential(db, {
      id: 'meta-cred',
      files: [{ name: 'sa.json', content: 'secret-body', contentEncoding: 'utf8', sizeBytes: 11 }],
    })
    const metas = dsModule.listCredentialFileMeta(db, 'meta-cred')
    expect(metas).toHaveLength(1)
    expect(metas[0]).toEqual({
      id: expect.any(Number) as number,
      credential_id: 'meta-cred',
      name: 'sa.json',
      content_encoding: 'utf8',
      size_bytes: 11,
      created_at: expect.any(Number) as number,
      updated_at: expect.any(Number) as number,
    })
    expect('content' in metas[0]).toBe(false)
  })

  it('listCredentialFileMeta 查询不读取 content（SQL 列投影验证）', () => {
    const db = dbModule.getDatabase()
    dsModule.createCredential(db, {
      id: 'meta-proj',
      files: [
        { name: 'sa.json', content: 'secret-body', contentEncoding: 'utf8', sizeBytes: 11 },
        {
          name: 'bin.dat',
          content: Buffer.from('secret-bytes').toString('base64'),
          contentEncoding: 'base64',
          sizeBytes: 12,
        },
      ],
    })

    const sqls: string[] = []
    const client = db.$client as unknown as { prepare: (sql: string) => unknown }
    const origPrepare = client.prepare.bind(client)
    client.prepare = ((sql: string) => {
      sqls.push(sql)
      return origPrepare(sql)
    }) as typeof client.prepare

    const metas = dsModule.listCredentialFileMeta(db, 'meta-proj')
    expect(metas).toHaveLength(2)

    const selectSql = sqls.find((s) => /^\s*select/i.test(s))
    expect(selectSql).toBeDefined()
    // SELECT 不得读取 "content" 列（元数据查询不读取 secret；"content_encoding" 不是 secret）
    expect(selectSql!.toLowerCase()).not.toContain('"content"')
  })

  it('replaceCredentialFiles 按 name 快照替换：新增、更新、删除', () => {
    const db = dbModule.getDatabase()
    dsModule.createCredential(db, {
      id: 'snap',
      files: [
        { name: 'keep.txt', content: 'v1', contentEncoding: 'utf8', sizeBytes: 2 },
        { name: 'remove.txt', content: 'gone', contentEncoding: 'utf8', sizeBytes: 4 },
      ],
    })

    dsModule.replaceCredentialFiles(
      db,
      'snap',
      [
        { name: 'keep.txt', content: 'v2', contentEncoding: 'utf8', sizeBytes: 2 },
        { name: 'add.txt', content: 'new', contentEncoding: 'utf8', sizeBytes: 3 },
      ],
      2000,
    )

    const rows = dsModule.listCredentialFiles(db, 'snap')
    expect(rows.map((r) => r.name).sort()).toEqual(['add.txt', 'keep.txt'])
    expect(rows.find((r) => r.name === 'keep.txt')!.content).toBe('v2')
    expect(rows.find((r) => r.name === 'add.txt')!.updated_at).toBe(2000)
    expect(rows.find((r) => r.name === 'keep.txt')!.updated_at).toBe(2000)
  })

  it('同 name 内容未变化时不更新 updated_at', () => {
    const db = dbModule.getDatabase()
    dsModule.createCredential(db, {
      id: 'stable',
      files: [{ name: 'f.txt', content: 'same', contentEncoding: 'utf8', sizeBytes: 4 }],
    })
    const before = dsModule.listCredentialFiles(db, 'stable')[0].updated_at

    dsModule.replaceCredentialFiles(
      db,
      'stable',
      [{ name: 'f.txt', content: 'same', contentEncoding: 'utf8', sizeBytes: 4 }],
      9999,
    )

    const after = dsModule.listCredentialFiles(db, 'stable')[0]
    expect(after.updated_at).toBe(before)
    expect(after.updated_at).not.toBe(9999)
  })

  it('updateCredential files 省略时文件不变', () => {
    const db = dbModule.getDatabase()
    dsModule.createCredential(db, {
      id: 'u',
      files: [{ name: 'f.txt', content: 'x', contentEncoding: 'utf8', sizeBytes: 1 }],
    })
    dsModule.updateCredential(db, 'u', { name: '改名' })
    const rows = dsModule.listCredentialFiles(db, 'u')
    expect(rows).toHaveLength(1)
    expect(rows[0].content).toBe('x')
  })

  it('updateCredential files=[] 清空文件', () => {
    const db = dbModule.getDatabase()
    dsModule.createCredential(db, {
      id: 'clear',
      files: [{ name: 'f.txt', content: 'x', contentEncoding: 'utf8', sizeBytes: 1 }],
    })
    dsModule.updateCredential(db, 'clear', { files: [] })
    expect(dsModule.listCredentialFiles(db, 'clear')).toEqual([])
  })

  it('updateCredential 带 files 完整替换快照', () => {
    const db = dbModule.getDatabase()
    dsModule.createCredential(db, {
      id: 'replace',
      env_text: 'K=V',
      files: [
        { name: 'a.txt', content: '1', contentEncoding: 'utf8', sizeBytes: 1 },
        { name: 'b.txt', content: '2', contentEncoding: 'utf8', sizeBytes: 1 },
      ],
    })
    const row = dsModule.updateCredential(db, 'replace', {
      files: [{ name: 'b.txt', content: '22', contentEncoding: 'utf8', sizeBytes: 2 }],
    })
    expect(row).toBeDefined()
    const rows = dsModule.listCredentialFiles(db, 'replace')
    expect(rows.map((r) => r.name)).toEqual(['b.txt'])
    expect(rows[0].content).toBe('22')
    // env_text 未被 update 触碰
    expect(dsModule.getCredential(db, 'replace')!.env_text).toBe('K=V')
  })

  it('deleteCredentialFiles 清空该凭据文件', () => {
    const db = dbModule.getDatabase()
    dsModule.createCredential(db, {
      id: 'del-files',
      files: [{ name: 'f.txt', content: 'x', contentEncoding: 'utf8', sizeBytes: 1 }],
    })
    dsModule.deleteCredentialFiles(db, 'del-files')
    expect(dsModule.listCredentialFiles(db, 'del-files')).toEqual([])
  })

  it('deleteCredential 级联删除文件行', () => {
    const db = dbModule.getDatabase()
    dsModule.createCredential(db, {
      id: 'cascade',
      files: [{ name: 'f.txt', content: 'x', contentEncoding: 'utf8', sizeBytes: 1 }],
    })
    dsModule.deleteCredential(db, 'cascade')
    expect(dsModule.getCredential(db, 'cascade')).toBeUndefined()
    expect(dsModule.listCredentialFiles(db, 'cascade')).toEqual([])
  })

  it('同一凭据重复文件名触发唯一约束', () => {
    const db = dbModule.getDatabase()
    dsModule.createCredential(db, {
      id: 'dup',
      files: [{ name: 'f.txt', content: '1', contentEncoding: 'utf8', sizeBytes: 1 }],
    })
    expect(() =>
      dsModule.replaceCredentialFiles(
        db,
        'dup',
        [
          { name: 'f.txt', content: 'a', contentEncoding: 'utf8', sizeBytes: 1 },
          { name: 'f.txt', content: 'b', contentEncoding: 'utf8', sizeBytes: 1 },
        ],
        100,
      ),
    ).toThrow()
  })

  it('不同凭据可使用相同文件名', () => {
    const db = dbModule.getDatabase()
    dsModule.createCredential(db, {
      id: 'c1',
      files: [{ name: 'f.txt', content: '1', contentEncoding: 'utf8', sizeBytes: 1 }],
    })
    dsModule.createCredential(db, {
      id: 'c2',
      files: [{ name: 'f.txt', content: '2', contentEncoding: 'utf8', sizeBytes: 1 }],
    })
    expect(dsModule.listCredentialFiles(db, 'c1')[0].content).toBe('1')
    expect(dsModule.listCredentialFiles(db, 'c2')[0].content).toBe('2')
  })
})
