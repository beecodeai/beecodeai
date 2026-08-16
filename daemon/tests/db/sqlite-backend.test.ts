import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const daemonRoot = join(import.meta.dirname, '../..')

function read(relativePath: string): string {
  return readFileSync(join(daemonRoot, relativePath), 'utf8')
}

describe('production SQLite backend', () => {
  it('uses Bun SQLite for checkpoint and Message Store connections', () => {
    for (const source of ['src/db/database.ts', 'src/session/message-store/sqlite-store.ts']) {
      expect(read(source)).toContain("from 'bun:sqlite'")
      expect(read(source)).not.toContain("from 'better-sqlite3'")
    }
  })

  it('does not ship better-sqlite3 as a production dependency', () => {
    const pkg = JSON.parse(read('package.json')) as {
      dependencies?: Record<string, string>
    }
    expect(pkg.dependencies).not.toHaveProperty('better-sqlite3')
  })
})
