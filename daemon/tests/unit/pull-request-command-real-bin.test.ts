import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const getLoginEnvironment = vi.hoisted(() => vi.fn())

vi.mock('../../src/services/login-shell.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/login-shell.js')>()),
  getLoginEnvironment,
}))

import { runPullRequestCommand } from '../../src/services/pull-request-adapters.js'

let root: string | undefined

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  root = undefined
  vi.clearAllMocks()
})

describe('runPullRequestCommand real binary integration', () => {
  it('skips a leading Session guard wrapper and executes the fake real CLI', async () => {
    root = mkdtempSync(join(tmpdir(), 'pull-request-real-bin-'))
    const wrapperDir = join(root, 'session-wrappers')
    const realDir = join(root, 'real-bin')
    const trace = join(root, 'trace')
    mkdirSync(wrapperDir)
    mkdirSync(realDir)
    writeFileSync(
      join(wrapperDir, 'mcporter'),
      `#!/bin/sh\n# beecodeai __internal guard\nprintf wrapper > ${JSON.stringify(trace)}\nexit 97\n`,
    )
    writeFileSync(
      join(realDir, 'mcporter'),
      `#!/bin/sh\nprintf real > ${JSON.stringify(trace)}\nprintf '{"source":"real"}'\n`,
    )
    chmodSync(join(wrapperDir, 'mcporter'), 0o755)
    chmodSync(join(realDir, 'mcporter'), 0o755)
    const pathEnv = [wrapperDir, realDir, '/usr/bin', '/bin'].join(delimiter)
    getLoginEnvironment.mockResolvedValue({ ...process.env, PATH: pathEnv })

    await expect(
      runPullRequestCommand('mcporter', ['call', 'gitee.merge_pull'], { cwd: root }),
    ).resolves.toMatchObject({ succeeded: true, stdout: '{"source":"real"}' })
    expect(getLoginEnvironment).toHaveBeenCalledWith(root)
    expect(readFileSync(trace, 'utf8')).toBe('real')
  })
})
