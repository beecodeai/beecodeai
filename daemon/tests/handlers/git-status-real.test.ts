import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../src/db/sessions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/db/sessions.js')>()),
  getSession: vi.fn(),
}))

import { getSession } from '../../src/db/sessions.js'
import { handleSessionGitStatus } from '../../src/handlers/session.js'
import type { HandlerCtx } from '../../src/rpc'
import { taskWorkdir } from '../../src/services/task-paths.js'

const ctx = { registry: {}, requestId: 'test' } as HandlerCtx
const tempDirs: string[] = []
let previousBeecodeaiDir: string | undefined

beforeEach(() => {
  vi.clearAllMocks()
  previousBeecodeaiDir = process.env.BEECODEAI_DIR
  const root = mkdtempSync(join(tmpdir(), 'git-status-handler-'))
  tempDirs.push(root)
  process.env.BEECODEAI_DIR = root
})

afterEach(() => {
  if (previousBeecodeaiDir === undefined) delete process.env.BEECODEAI_DIR
  else process.env.BEECODEAI_DIR = previousBeecodeaiDir
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('handleSessionGitStatus real managed subdirectory', () => {
  it('returns the real Git branch and dirty changes for a configured two-level subdirectory', async () => {
    const taskId = 'task'
    const agentId = 'agent'
    const managedRoot = taskWorkdir(taskId, agentId)
    const subdirectory = join(managedRoot, 'packages', 'app')
    mkdirSync(join(managedRoot, 'sub'), { recursive: true })
    mkdirSync(subdirectory, { recursive: true })
    execFileSync('git', ['init', '--quiet', '--initial-branch=main'], { cwd: managedRoot })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: managedRoot })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: managedRoot })
    writeFileSync(join(managedRoot, 'sub', '旧 name.txt'), 'initial\n')
    execFileSync('git', ['add', '.'], { cwd: managedRoot })
    execFileSync('git', ['commit', '--quiet', '-m', 'initial'], { cwd: managedRoot })
    execFileSync('git', ['mv', 'sub/旧 name.txt', 'sub/新 name.txt'], { cwd: managedRoot })

    vi.mocked(getSession).mockReturnValue({
      id: 'session',
      task_id: taskId,
      agent_id: agentId,
      workdir: subdirectory,
      ended_at: null,
      created_at: 1,
    } as any)

    await expect(handleSessionGitStatus(ctx, { session_id: 'session' })).resolves.toMatchObject({
      status: 'git',
      branch: { kind: 'branch', name: 'main' },
      isClean: false,
      changes: [{ code: 'R.', path: 'sub/新 name.txt', oldPath: 'sub/旧 name.txt' }],
    })
  })
})
