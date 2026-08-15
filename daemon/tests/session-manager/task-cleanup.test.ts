import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { taskSessionsDir, taskWorkdirsDir } from '../../src/services/task-paths'
import { SessionManager } from '../../src/session-manager/session-manager'

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'task-cleanup-'))
  vi.stubEnv('BEECODEAI_DIR', root)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})
async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}
function manager() {
  return new SessionManager({
    prepare: async () => ({ close: async () => {}, status: () => 'idle' as const }),
  })
}

describe('Task materialization cleanup', () => {
  it('deletes Task workdirs and Session assets while preserving the checkpoint database', async () => {
    const workdirs = taskWorkdirsDir('task-1')
    const sessions = taskSessionsDir('task-1')
    const checkpoint = join(root, 'session-checkpoints.sqlite')
    await mkdir(join(workdirs, 'agent-a'), { recursive: true })
    await mkdir(sessions, { recursive: true })
    await writeFile(join(workdirs, 'agent-a', 'file.txt'), 'worktree')
    await writeFile(join(sessions, 'session-1.sqlite'), 'messages')
    await writeFile(checkpoint, 'checkpoint')

    const subject = manager()
    await expect(subject.cleanupTask('task-1')).resolves.toEqual({ status: 'cleaned' })
    expect(await exists(workdirs)).toBe(false)
    expect(await exists(sessions)).toBe(false)
    expect(await exists(checkpoint)).toBe(true)
    await expect(subject.cleanupTask('task-1')).resolves.toEqual({ status: 'already-cleaned' })
  })

  it('rejects the entire cleanup when a target path contains a symbolic link', async () => {
    const workdirs = taskWorkdirsDir('task-1')
    const sessions = taskSessionsDir('task-1')
    const externalSessions = join(root, 'external-sessions')
    await mkdir(workdirs, { recursive: true })
    await writeFile(join(workdirs, 'keep.txt'), 'worktree')
    await mkdir(externalSessions, { recursive: true })
    await writeFile(join(externalSessions, 'keep.sqlite'), 'messages')
    await symlink(externalSessions, sessions, 'dir')

    await expect(manager().cleanupTask('task-1')).rejects.toMatchObject({
      code: 'InternalError',
      message: expect.stringContaining('symbolic link'),
    })
    expect(await exists(workdirs)).toBe(true)
    expect(await exists(sessions)).toBe(true)
    expect(await exists(join(externalSessions, 'keep.sqlite'))).toBe(true)
  })

  it('rejects cleanup while the Task has a non-terminal Session', async () => {
    const subject = manager()
    await subject.ensure({ sessionId: 'session-1', taskId: 'task-1', agentId: 'agent-a' })
    await expect(subject.cleanupTask('task-1')).rejects.toMatchObject({
      code: 'SessionUnavailable',
    })
    await subject.closeLocal('session-1', 'close')
    await expect(subject.cleanupTask('task-1')).resolves.toEqual({ status: 'already-cleaned' })
  })

  it('rejects Task IDs that could escape the managed Task root', async () => {
    await expect(manager().cleanupTask('../outside')).rejects.toThrow(/路径分隔符/)
  })
})
