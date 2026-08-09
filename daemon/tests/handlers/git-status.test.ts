import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../src/db/sessions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/db/sessions.js')>()),
  getSession: vi.fn(),
}))
vi.mock('../../src/handlers/git-status.js', () => ({ getGitStatus: vi.fn() }))

import { getSession } from '../../src/db/sessions'
import { getGitStatus } from '../../src/handlers/git-status'
import { handleSessionGitStatus } from '../../src/handlers/session'
import type { HandlerCtx } from '../../src/rpc'
import { taskWorkdir } from '../../src/services/task-paths'

const ctx = { registry: {}, requestId: 'test' } as HandlerCtx
const session = {
  id: 's1',
  task_id: 't',
  agent_id: 'a',
  workdir: `${taskWorkdir('t', 'a')}/packages/app`,
  ended_at: null,
  created_at: 1,
} as any
describe('handleSessionGitStatus', () => {
  beforeEach(() => vi.clearAllMocks())
  it('returns not_git distinctly', async () => {
    vi.mocked(getSession).mockReturnValue(session)
    vi.mocked(getGitStatus).mockResolvedValue({ status: 'not_git' })
    await expect(handleSessionGitStatus(ctx, { session_id: 's1' })).resolves.toEqual({
      status: 'not_git',
    })
    expect(getGitStatus).toHaveBeenCalledWith(
      session.workdir,
      taskWorkdir(session.task_id, session.agent_id),
    )
  })
  it('uses an external local path itself as the marker directory', async () => {
    const localPathSession = { ...session, workdir: '/tmp/external-local-path' }
    vi.mocked(getSession).mockReturnValue(localPathSession)
    vi.mocked(getGitStatus).mockResolvedValue({ status: 'not_git' })

    await handleSessionGitStatus(ctx, { session_id: 's1' })

    expect(getGitStatus).toHaveBeenCalledWith(localPathSession.workdir, localPathSession.workdir)
  })

  it('returns a structured git state', async () => {
    vi.mocked(getSession).mockReturnValue(session)
    vi.mocked(getGitStatus).mockResolvedValue({
      status: 'git',
      branch: { kind: 'branch', name: 'main' },
      isClean: true,
      changes: [],
    })
    await expect(handleSessionGitStatus(ctx, { session_id: 's1' })).resolves.toEqual({
      status: 'git',
      branch: { kind: 'branch', name: 'main' },
      isClean: true,
      changes: [],
    })
    expect(getGitStatus).toHaveBeenCalledWith(
      session.workdir,
      taskWorkdir(session.task_id, session.agent_id),
    )
  })
})
