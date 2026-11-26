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
 * 已合入 main 的迁移被删除/改写：migrator 只比较迁移的 `when`、不校验文件 hash；一旦已部署库
 * 跑过的迁移文件被改写，全新库与已部署库就会永久分叉。默认分支是「已合入」的锚点。
 *
 * 这只是判断「改了没有」，判断不了「该不该改」：db:check 把它作为警告输出，由 review 确认；
 * 撤销没发版的迁移、重建基线都属于允许的维护动作。
 * 纯仓库/git 校验，不读取任何已部署数据库；`baseRef` 由调用方给出（本地为 `origin/main`）。
 * 返回改动说明列表，空数组表示没有改动。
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
 * 基线首条 `when` 调大：停在旧锚点的库会重放整条基线（建表冲突、启动失败）。
 * 只作为 db:check 的警告，不阻断——是否接受由 review 判断。
 */
export function findBaselineWhenIncrease(options: {
  repoRoot: string
  baseRef: string
}): string | null {
  const { repoRoot, baseRef } = options
  const mergeBase = git(repoRoot, ['merge-base', baseRef, 'HEAD']).trim()
  const committedEntries = parseEntries(git(repoRoot, ['show', `${mergeBase}:${JOURNAL_PATH}`]))
  const absolute = join(repoRoot, JOURNAL_PATH)
  if (!existsSync(absolute)) return null
  const currentEntries = parseEntries(readFileSync(absolute, 'utf8'))
  const before = committedEntries[0]?.when
  const after = currentEntries[0]?.when
  if (typeof before !== 'number' || typeof after !== 'number' || after <= before) return null
  return `baseline when increased: ${before} -> ${after} (${JOURNAL_PATH} #0)`
}
