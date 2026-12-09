import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  listDirectories,
  restoreSeedDirectories,
  writeSeedDirectories,
} from '../../../src/db/pglite-seed.js'

let root = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pglite-seed-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('pglite seed directories', () => {
  it('列出空目录，并能在新数据目录里重建', () => {
    const seed = join(root, 'seed')
    mkdirSync(join(seed, 'pg_wal', 'archive_status'), { recursive: true })
    mkdirSync(join(seed, 'pg_stat_tmp'), { recursive: true })
    mkdirSync(join(seed, 'base'), { recursive: true })
    writeFileSync(join(seed, 'PG_VERSION'), '18\n')

    const dirs = listDirectories(seed)
    expect(dirs).toContain('pg_wal')
    expect(dirs).toContain('pg_wal/archive_status')
    expect(dirs).toContain('pg_stat_tmp')

    const listFile = join(root, 'seed-dirs.txt')
    writeSeedDirectories(seed, listFile)

    const data = join(root, 'data')
    mkdirSync(data, { recursive: true })
    restoreSeedDirectories(data, listFile)
    expect(existsSync(join(data, 'pg_wal', 'archive_status'))).toBe(true)
    expect(existsSync(join(data, 'pg_stat_tmp'))).toBe(true)
  })
})
