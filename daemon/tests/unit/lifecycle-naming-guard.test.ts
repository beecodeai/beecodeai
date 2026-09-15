/**
 * 统一命名守卫（任务 43414）。
 *
 * 生命周期名字是「一个概念一个字符串」：TurnStarted / TurnEnded / SessionTerminated。
 * 改名时最容易漏的是**消费方**（验收 verifier、专项 verify 脚本、服务端/前端投影），
 * 所以这里用一条机械检查兜住：旧名字只允许出现在集中 legacy 别名表里。
 *
 * 允许清单（每条都要有理由，不接受「顺手加」）：
 * - daemon/src/session/control-facts.ts：唯一的 legacy 别名表（只读旧 store）；
 * - webapp 的 chat 状态机内部词表用它自己的键名（与 wire 事件名是两套命名），
 *   session-events.ts 负责把 wire 名字映射过去。
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const repoRoot = join(import.meta.dirname, '..', '..', '..')

const LEGACY_NAMES = ["'turn-ended'", "'session-terminal'"] as const

const ALLOWED_FILES = new Set([
  'daemon/src/session/control-facts.ts',
  'webapp/src/services/chat-state-machine/index.ts',
  'webapp/src/services/session-events.ts',
])

const SCAN_ROOTS = [
  'daemon/src',
  'daemon/scripts',
  'server/src',
  'deploy/acceptance/verifier',
  'webapp/src',
] as const

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mjs', '.js'] as const

function* walk(relativeDir: string): Generator<string> {
  const dir = join(repoRoot, relativeDir)
  let entries: import('node:fs').Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const relative = `${relativeDir}/${entry.name}`
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue
      yield* walk(relative)
      continue
    }
    if (SOURCE_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) yield relative
  }
}

describe('lifecycle naming guard', () => {
  it('只有集中 legacy 别名表（与 webapp 内部词表）才允许出现旧名字', () => {
    const offenders: string[] = []
    for (const root of SCAN_ROOTS) {
      for (const relative of walk(root)) {
        if (ALLOWED_FILES.has(relative)) continue
        const content = readFileSync(join(repoRoot, relative), 'utf8')
        for (const legacy of LEGACY_NAMES) {
          if (content.includes(legacy)) offenders.push(`${relative} -> ${legacy}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })
})
