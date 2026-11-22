import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const MIGRATION_DIR = 'server/drizzle'
const JOURNAL_PATH = `${MIGRATION_DIR}/meta/_journal.json`

function git(repoRoot: string, args: string[]): string {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' })
}

function sha256(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

interface JournalEntry {
  when?: number
  tag?: string
}

function parseEntries(raw: string): JournalEntry[] {
  return (JSON.parse(raw) as { entries?: JournalEntry[] }).entries ?? []
}

/**
 * 已应用迁移不可变：migrator 只比较迁移的 `when`、不校验文件 hash；一旦已部署库跑过的迁移
 * 文件被改写，全新库与已部署库就会永久分叉。默认分支是「已发布」的锚点——它上面已存在的
 * `*.sql` 与 `_journal.json` 既有条目不得改动。
 *
 * 纯仓库/git 校验，不读取任何已部署数据库；`baseRef` 由调用方给出（本地为 `origin/main`）。
 * 返回违规说明列表，空数组表示通过。
 */
export function findAppliedMigrationViolations(options: {
  repoRoot: string
  baseRef: string
}): string[] {
  const { repoRoot, baseRef } = options
  const mergeBase = git(repoRoot, ['merge-base', baseRef, 'HEAD']).trim()
  const violations: string[] = []

  const listed = git(repoRoot, ['ls-tree', '-r', '--name-only', mergeBase, '--', MIGRATION_DIR])
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)

  for (const file of listed.filter((name) => name.endsWith('.sql'))) {
    const absolute = join(repoRoot, file)
    if (!existsSync(absolute)) {
      violations.push(`applied migration deleted: ${file}`)
      continue
    }
    const committed = execFileSync('git', ['show', `${mergeBase}:${file}`], { cwd: repoRoot })
    if (sha256(committed) !== sha256(readFileSync(absolute)))
      violations.push(`applied migration modified: ${file}`)
  }

  if (listed.includes(JOURNAL_PATH)) {
    const absolute = join(repoRoot, JOURNAL_PATH)
    if (!existsSync(absolute)) {
      violations.push(`applied migration journal deleted: ${JOURNAL_PATH}`)
    } else {
      const committedEntries = parseEntries(git(repoRoot, ['show', `${mergeBase}:${JOURNAL_PATH}`]))
      const currentEntries = parseEntries(readFileSync(absolute, 'utf8'))
      if (currentEntries.length < committedEntries.length)
        violations.push(`applied migration journal truncated: ${JOURNAL_PATH}`)
      else
        for (const [index, entry] of committedEntries.entries())
          if (JSON.stringify(currentEntries[index]) !== JSON.stringify(entry)) {
            violations.push(`applied migration journal entry changed: ${JOURNAL_PATH} #${index}`)
            break
          }
    }
  }

  return violations
}

/**
 * 整链压缩为单条基线：默认分支上的迁移被全部折叠进一条新基线，基线 `when` 固定为原链最后一条。
 * 这是唯一允许改动已应用迁移的常规形状；基线内容仍由 `db:check` 的结构比对兜住。
 */
export function isCompleteRebaseline(options: { repoRoot: string; baseRef: string }): boolean {
  const { repoRoot, baseRef } = options
  const mergeBase = git(repoRoot, ['merge-base', baseRef, 'HEAD']).trim()
  const committedEntries = parseEntries(git(repoRoot, ['show', `${mergeBase}:${JOURNAL_PATH}`]))
  if (committedEntries.length < 2) return false

  const absolute = join(repoRoot, JOURNAL_PATH)
  if (!existsSync(absolute)) return false
  const currentEntries = parseEntries(readFileSync(absolute, 'utf8'))
  if (currentEntries.length !== 1) return false

  const current = currentEntries[0]
  if (!current || typeof current.when !== 'number') return false
  if (current.when !== committedEntries.at(-1)?.when) return false
  if (!current.tag) return false

  const baseline = `${MIGRATION_DIR}/${current.tag}.sql`
  if (!existsSync(join(repoRoot, baseline))) return false

  const applied = git(repoRoot, ['ls-tree', '-r', '--name-only', mergeBase, '--', MIGRATION_DIR])
    .split('\n')
    .map((line) => line.trim())
    .filter((file) => file.endsWith('.sql'))
  return applied.every((file) => file === baseline || !existsSync(join(repoRoot, file)))
}
