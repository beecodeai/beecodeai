/**
 * credential-materializer 安全物化测试
 *
 * 覆盖：env 与多文件同时物化、目录 0700/文件 0600、base64 解码落盘、
 * 重新物化原子覆盖、不存在 credential 跳过、非法文件名防御拒绝。
 * 使用纯 fixture，不包含真实 secret。
 */
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const DB_PATH_ENV = 'BEECODEAI_DB_PATH'

function modeOf(path: string): number {
  return statSync(path).mode & 0o777
}

describe('credential-materializer', () => {
  let tmpDir: string
  let tmpDbPath: string
  let prevDbPath: string | undefined
  let prevBeesDir: string | undefined
  let prevBtrfs: string | undefined
  let dbModule: typeof import('../../src/db/database.js')
  let dsModule: typeof import('../../src/db/credentials.js')
  let materializer: typeof import('../../src/services/credential-materializer.js')
  let paths: typeof import('../../src/services/task-paths.js')

  beforeEach(async () => {
    vi.resetModules()
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-mat-'))
    tmpDbPath = join(tmpDir, 'test.db')
    prevDbPath = process.env[DB_PATH_ENV]
    prevBeesDir = process.env.BEECODEAI_DIR
    prevBtrfs = process.env.BEECODEAI_TASK_BTRFS_SUBVOLUMES_ENABLED
    process.env[DB_PATH_ENV] = tmpDbPath
    process.env.BEECODEAI_DIR = join(tmpDir, 'bees')
    process.env.BEECODEAI_TASK_BTRFS_SUBVOLUMES_ENABLED = 'false'
    dbModule = await import('../../src/db/database.js')
    dsModule = await import('../../src/db/credentials.js')
    materializer = await import('../../src/services/credential-materializer.js')
    paths = await import('../../src/services/task-paths.js')
  })

  afterEach(() => {
    dbModule.closeDatabase()
    if (prevDbPath === undefined) delete process.env[DB_PATH_ENV]
    else process.env[DB_PATH_ENV] = prevDbPath
    if (prevBeesDir === undefined) delete process.env.BEECODEAI_DIR
    else process.env.BEECODEAI_DIR = prevBeesDir
    if (prevBtrfs === undefined) delete process.env.BEECODEAI_TASK_BTRFS_SUBVOLUMES_ENABLED
    else process.env.BEECODEAI_TASK_BTRFS_SUBVOLUMES_ENABLED = prevBtrfs
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('env + files 同时物化到 task credentials 目录', async () => {
    const db = dbModule.getDatabase()
    const taskId = 'task-1'
    dsModule.createCredential(db, {
      id: 'ds1',
      env_text: 'API_TOKEN=abc',
      files: [
        { name: 'sa.json', content: '{"a":1}', contentEncoding: 'utf8', sizeBytes: 7 },
        {
          name: 'bin.dat',
          content: Buffer.from([0x30, 0x31, 0xff]).toString('base64'),
          contentEncoding: 'base64',
          sizeBytes: 3,
        },
      ],
    })

    const result = await materializer.materializeCredential(db, taskId, 'ds1')

    const envPath = paths.taskCredentialEnv(taskId, 'ds1')
    const fileDir = paths.taskCredentialDir(taskId, 'ds1')
    expect(result).toContain(envPath)
    expect(readFileSync(envPath, 'utf8')).toBe('API_TOKEN=abc')
    expect(modeOf(envPath)).toBe(0o600)

    expect(readFileSync(join(fileDir, 'sa.json'), 'utf8')).toBe('{"a":1}')
    expect(
      Buffer.compare(readFileSync(join(fileDir, 'bin.dat')), Buffer.from([0x30, 0x31, 0xff])),
    ).toBe(0)

    // 目录 0700、文件 0600
    expect(modeOf(paths.taskCredentialsDir(taskId))).toBe(0o700)
    expect(modeOf(fileDir)).toBe(0o700)
    expect(modeOf(join(fileDir, 'sa.json'))).toBe(0o600)
    expect(modeOf(join(fileDir, 'bin.dat'))).toBe(0o600)
  })

  it('只有 env 的 credential 也物化 .env 文件，不创建子目录', async () => {
    const db = dbModule.getDatabase()
    const taskId = 'task-2'
    dsModule.createCredential(db, { id: 'env-only', env_text: 'A=B' })

    const result = await materializer.materializeCredential(db, taskId, 'env-only')
    expect(result).toHaveLength(1)
    expect(readFileSync(paths.taskCredentialEnv(taskId, 'env-only'), 'utf8')).toBe('A=B')
    expect(modeOf(paths.taskCredentialsDir(taskId))).toBe(0o700)
    // 无文件集合时不应创建凭据子目录
    expect(() => lstatSync(paths.taskCredentialDir(taskId, 'env-only'))).toThrow()
  })

  it('重新物化原子覆盖旧内容', async () => {
    const db = dbModule.getDatabase()
    const taskId = 'task-3'
    dsModule.createCredential(db, {
      id: 'ds1',
      env_text: 'OLD=1',
      files: [{ name: 'f.txt', content: 'old', contentEncoding: 'utf8', sizeBytes: 3 }],
    })
    await materializer.materializeCredential(db, taskId, 'ds1')

    // 更新内容后重新物化
    dsModule.updateCredential(db, 'ds1', {
      env_text: 'NEW=2',
      files: [{ name: 'f.txt', content: 'new-content', contentEncoding: 'utf8', sizeBytes: 11 }],
    })
    await materializer.materializeCredential(db, taskId, 'ds1')

    expect(readFileSync(paths.taskCredentialEnv(taskId, 'ds1'), 'utf8')).toBe('NEW=2')
    expect(readFileSync(join(paths.taskCredentialDir(taskId, 'ds1'), 'f.txt'), 'utf8')).toBe(
      'new-content',
    )
    // 无半写残留：临时文件已清理
    const dirEntries = readdirSafe(paths.taskCredentialDir(taskId, 'ds1'))
    expect(dirEntries.filter((n) => n.startsWith('.tmp'))).toEqual([])
  })

  it('不存在的 credential 返回空且不创建目录', async () => {
    const db = dbModule.getDatabase()
    const taskId = 'task-4'
    const result = await materializer.materializeCredential(db, taskId, 'ghost')
    expect(result).toEqual([])
    expect(() => lstatSync(paths.taskCredentialsDir(taskId))).toThrow()
  })

  it('materializeCredentials 物化多个凭据', async () => {
    const db = dbModule.getDatabase()
    const taskId = 'task-5'
    dsModule.createCredential(db, { id: 'a', env_text: 'A=1' })
    dsModule.createCredential(db, {
      id: 'b',
      files: [{ name: 'b.txt', content: 'b', contentEncoding: 'utf8', sizeBytes: 1 }],
    })

    const result = await materializer.materializeCredentials(db, taskId, ['a', 'b', 'ghost'])
    // a: env 1 个；b: env + b.txt 共 2 个；ghost 不存在跳过
    expect(result).toHaveLength(3)
    expect(result).toContain(paths.taskCredentialEnv(taskId, 'a'))
    expect(result).toContain(paths.taskCredentialEnv(taskId, 'b'))
    expect(result).toContain(join(paths.taskCredentialDir(taskId, 'b'), 'b.txt'))
    expect(readFileSync(paths.taskCredentialEnv(taskId, 'a'), 'utf8')).toBe('A=1')
    expect(readFileSync(join(paths.taskCredentialDir(taskId, 'b'), 'b.txt'), 'utf8')).toBe('b')
  })

  it('物化层拒绝越界文件名（DB 数据异常时防御）', async () => {
    const db = dbModule.getDatabase()
    const taskId = 'task-6'
    dsModule.createCredential(db, { id: 'bad-file' })

    // 直接向 DB 插入越界文件名（绕过正常校验路径，模拟脏数据）
    const raw = db.$client.prepare(
      'INSERT INTO credential_files (credential_id, name, content, content_encoding, size_bytes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    raw.run('bad-file', '../escape.txt', 'x', 'utf8', 1, 1, 1)

    await expect(materializer.materializeCredential(db, taskId, 'bad-file')).rejects.toThrow()
  })
})

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}
