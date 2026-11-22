import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  findAppliedMigrationViolations,
  isCompleteRebaseline,
} from '../../scripts/db/migration-immutability.js'

const BASELINE_SQL = 'server/drizzle/0000_canonical-postgresql.sql'
const NEXT_SQL = 'server/drizzle/0001_add_users.sql'
const THIRD_SQL = 'server/drizzle/0002_add_posts.sql'
const JOURNAL_PATH = 'server/drizzle/meta/_journal.json'
const BASELINE_SQL_CONTENT = 'CREATE TABLE "users" ("id" text PRIMARY KEY);\n'
const JOURNAL_ENTRY = {
  idx: 0,
  version: '7',
  when: 1000,
  tag: '0000_canonical-postgresql',
  breakpoints: true,
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

function writeJournal(root: string, entries: unknown[]): void {
  writeFileSync(
    join(root, JOURNAL_PATH),
    JSON.stringify({ version: '7', dialect: 'postgresql', entries }, null, 2),
  )
}

function initRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'migration-immutability-'))
  git(root, ['init', '-q', '-b', 'main'])
  git(root, ['config', 'user.email', 'test@example.com'])
  git(root, ['config', 'user.name', 'Test'])
  mkdirSync(join(root, 'server/drizzle/meta'), { recursive: true })
  writeFileSync(join(root, BASELINE_SQL), BASELINE_SQL_CONTENT)
  writeJournal(root, [JOURNAL_ENTRY])
  git(root, ['add', '-A'])
  git(root, ['commit', '-q', '-m', 'baseline'])
  // 「已发布」的锚点 main 保持不动，后续改动落在 feature 分支上。
  git(root, ['checkout', '-q', '-b', 'feature'])
  return root
}

function initChainRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'migration-rebaseline-'))
  git(root, ['init', '-q', '-b', 'main'])
  git(root, ['config', 'user.email', 'test@example.com'])
  git(root, ['config', 'user.name', 'Test'])
  mkdirSync(join(root, 'server/drizzle/meta'), { recursive: true })
  writeFileSync(join(root, BASELINE_SQL), BASELINE_SQL_CONTENT)
  writeFileSync(join(root, NEXT_SQL), 'ALTER TABLE "users" ADD COLUMN "name" text;\n')
  writeFileSync(join(root, THIRD_SQL), 'ALTER TABLE "users" ADD COLUMN "bio" text;\n')
  writeJournal(root, [
    JOURNAL_ENTRY,
    { ...JOURNAL_ENTRY, idx: 1, when: 2000, tag: '0001_add_users' },
    { ...JOURNAL_ENTRY, idx: 2, when: 3000, tag: '0002_add_posts' },
  ])
  git(root, ['add', '-A'])
  git(root, ['commit', '-q', '-m', 'chain'])
  git(root, ['checkout', '-q', '-b', 'feature'])
  return root
}

describe('migration-immutability', () => {
  let root: string

  beforeEach(() => {
    root = initRepo()
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('passes when applied migrations are untouched', () => {
    expect(findAppliedMigrationViolations({ repoRoot: root, baseRef: 'main' })).toEqual([])
  })

  it('flags a modified applied migration', () => {
    writeFileSync(join(root, BASELINE_SQL), `${BASELINE_SQL_CONTENT}-- drift\n`)
    git(root, ['commit', '-aq', '-m', 'drift'])
    expect(findAppliedMigrationViolations({ repoRoot: root, baseRef: 'main' })).toEqual([
      `applied migration modified: ${BASELINE_SQL}`,
    ])
  })

  it('flags an applied migration changed only in the working tree', () => {
    writeFileSync(join(root, BASELINE_SQL), `${BASELINE_SQL_CONTENT}-- uncommitted\n`)
    expect(findAppliedMigrationViolations({ repoRoot: root, baseRef: 'main' })).toEqual([
      `applied migration modified: ${BASELINE_SQL}`,
    ])
  })

  it('flags a deleted applied migration', () => {
    rmSync(join(root, BASELINE_SQL))
    git(root, ['add', '-A'])
    git(root, ['commit', '-q', '-m', 'delete'])
    expect(findAppliedMigrationViolations({ repoRoot: root, baseRef: 'main' })).toEqual([
      `applied migration deleted: ${BASELINE_SQL}`,
    ])
  })

  it('flags a changed journal entry', () => {
    writeJournal(root, [{ ...JOURNAL_ENTRY, when: 2000 }])
    git(root, ['commit', '-aq', '-m', 'rewrite journal'])
    expect(findAppliedMigrationViolations({ repoRoot: root, baseRef: 'main' })).toEqual([
      `applied migration journal entry changed: ${JOURNAL_PATH} #0`,
    ])
  })

  it('flags a truncated journal', () => {
    writeJournal(root, [])
    expect(findAppliedMigrationViolations({ repoRoot: root, baseRef: 'main' })).toEqual([
      `applied migration journal truncated: ${JOURNAL_PATH}`,
    ])
  })

  it('allows a new migration appended to the chain', () => {
    writeFileSync(join(root, NEXT_SQL), 'CREATE TABLE "posts" ("id" text PRIMARY KEY);\n')
    writeJournal(root, [
      JOURNAL_ENTRY,
      { ...JOURNAL_ENTRY, idx: 1, when: 2000, tag: '0001_add_users' },
    ])
    git(root, ['add', '-A'])
    git(root, ['commit', '-q', '-m', 'add migration'])
    expect(findAppliedMigrationViolations({ repoRoot: root, baseRef: 'main' })).toEqual([])
  })
})

describe('isCompleteRebaseline', () => {
  let root: string

  beforeEach(() => {
    root = initChainRepo()
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  function collapse(
    when: number,
    options: { keepSecond?: boolean; extraEntries?: unknown[] } = {},
  ): void {
    if (!options.keepSecond) rmSync(join(root, NEXT_SQL))
    rmSync(join(root, THIRD_SQL))
    writeFileSync(join(root, BASELINE_SQL), `${BASELINE_SQL_CONTENT}-- collapsed\n`)
    writeJournal(root, [
      { ...JOURNAL_ENTRY, when, tag: '0000_canonical-postgresql' },
      ...(options.extraEntries ?? []),
    ])
  }

  it('recognizes a complete collapse that keeps the last applied when', () => {
    collapse(3000)
    expect(isCompleteRebaseline({ repoRoot: root, baseRef: 'main' })).toBe(true)
    expect(
      findAppliedMigrationViolations({ repoRoot: root, baseRef: 'main' }).length,
    ).toBeGreaterThan(0)
  })

  it('rejects a collapse that keeps an earlier when', () => {
    collapse(2000)
    expect(isCompleteRebaseline({ repoRoot: root, baseRef: 'main' })).toBe(false)
  })

  it('rejects a collapse that leaves another applied migration in place', () => {
    collapse(3000, { keepSecond: true })
    expect(isCompleteRebaseline({ repoRoot: root, baseRef: 'main' })).toBe(false)
  })

  it('rejects a journal that is not a single baseline', () => {
    collapse(3000, {
      extraEntries: [{ ...JOURNAL_ENTRY, idx: 1, when: 4000, tag: '0001_add_users' }],
    })
    expect(isCompleteRebaseline({ repoRoot: root, baseRef: 'main' })).toBe(false)
  })
})
