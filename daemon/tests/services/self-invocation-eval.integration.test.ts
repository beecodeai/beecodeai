import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const modulePath = fileURLToPath(new URL('../../src/services/self-invocation.ts', import.meta.url))

// `bun -e` 会把 eval 程序本身放进 process.execArgv。修复前 resolveSelfInvocation 会把它拼进
// argsPrefix，重新执行时 Bun 又跑一遍 eval 代码（分片 runner 因此递归 spawn 自己）。
const isBun = typeof Bun !== 'undefined'

describe('self invocation under bun -e', () => {
  it.skipIf(!isBun)('does not put the eval program into the resolved argsPrefix', () => {
    const script = [
      `const { resolveSelfInvocation } = await import(${JSON.stringify(modulePath)})`,
      'process.stdout.write(JSON.stringify(resolveSelfInvocation().argsPrefix))',
    ].join('\n')

    const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' })

    expect(result.status, result.stderr).toBe(0)
    const argsPrefix = JSON.parse(result.stdout) as string[]
    expect(argsPrefix).not.toContain('-e')
    expect(argsPrefix).not.toContain('--eval')
    expect(argsPrefix.at(-1)?.endsWith('/cli/index.ts')).toBe(true)
  })
})
