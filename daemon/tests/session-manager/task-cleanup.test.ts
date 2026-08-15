import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { taskSessionsDir, tasksRoot, taskWorkdirsDir } from '../../src/services/task-paths'
import { SessionManager } from '../../src/session-manager/session-manager'

let root: string
let externalRoot: string | undefined
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'task-cleanup-'))
  externalRoot = undefined
  vi.stubEnv('BEECODEAI_DIR', root)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
  if (externalRoot) await rm(externalRoot, { recursive: true, force: true })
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

  it('rejects cleanup when an intermediate Task directory is a symbolic link', async () => {
    externalRoot = await mkdtemp(join(tmpdir(), 'task-cleanup-external-'))
    const externalWorkdirs = join(externalRoot, 'workdirs')
    const externalSessions = join(externalRoot, 'sessions')
    await mkdir(externalWorkdirs, { recursive: true })
    await mkdir(externalSessions, { recursive: true })
    await writeFile(join(externalWorkdirs, 'keep.txt'), 'worktree')
    await writeFile(join(externalSessions, 'keep.sqlite'), 'messages')
    await mkdir(tasksRoot(), { recursive: true })
    await symlink(externalRoot, join(tasksRoot(), 'task-1'), 'dir')

    await expect(manager().cleanupTask('task-1')).rejects.toMatchObject({
      code: 'InternalError',
      message: expect.stringContaining('symbolic link'),
    })
    expect(await exists(join(externalWorkdirs, 'keep.txt'))).toBe(true)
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
