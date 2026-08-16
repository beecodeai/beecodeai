import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { taskRoot, tasksRoot } from '../../src/services/task-paths'
import { SessionManager } from '../../src/session-manager/session-manager'

// Exercise the ordinary-directory backend even when the host's default temp directory is Btrfs.
const directoryStorageTmp = existsSync('/dev/shm') ? '/dev/shm' : tmpdir()

let root: string
let externalRoot: string | undefined
beforeEach(async () => {
  root = await mkdtemp(join(directoryStorageTmp, 'task-cleanup-'))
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
  it('deletes the complete Task root while preserving data outside it', async () => {
    const task = taskRoot(1017)
    const checkpoint = join(root, 'session-checkpoints.sqlite')
    await mkdir(join(task, 'workdirs', 'agent-a'), { recursive: true })
    await mkdir(join(task, 'sessions'), { recursive: true })
    await mkdir(join(task, 'credentials'), { recursive: true })
    await mkdir(join(task, 'referenced-repos', 'repo-a'), { recursive: true })
    await writeFile(join(task, 'workdirs', 'agent-a', 'file.txt'), 'worktree')
    await writeFile(join(task, 'sessions', 'session-1.sqlite'), 'messages')
    await writeFile(join(task, 'credentials', 'credential.env'), 'secret')
    await writeFile(join(task, 'referenced-repos', 'repo-a', 'repo.txt'), 'repository')
    await writeFile(join(task, 'other-private-data.txt'), 'other')
    await writeFile(checkpoint, 'checkpoint')

    const subject = manager()
    await expect(subject.cleanupTask(1017)).resolves.toEqual({ status: 'cleaned' })
    expect(await exists(task)).toBe(false)
    expect(await exists(checkpoint)).toBe(true)
    await expect(subject.cleanupTask(1017)).resolves.toEqual({ status: 'already-cleaned' })
  })

  it('removes a symlink Task root without following it', async () => {
    externalRoot = await mkdtemp(join(tmpdir(), 'task-cleanup-external-'))
    await writeFile(join(externalRoot, 'keep.txt'), 'external')
    await mkdir(tasksRoot(), { recursive: true })
    await symlink(externalRoot, taskRoot(1017), 'dir')

    await expect(manager().cleanupTask(1017)).resolves.toEqual({ status: 'cleaned' })
    expect(await exists(taskRoot(1017))).toBe(false)
    expect(await exists(join(externalRoot, 'keep.txt'))).toBe(true)
  })

  it('rejects cleanup while the Task has a non-terminal Session', async () => {
    const subject = manager()
    await subject.ensure({ sessionId: 'session-1', taskId: 1017, agentId: 'agent-a' })
    await expect(subject.cleanupTask(1017)).rejects.toMatchObject({
      code: 'SessionUnavailable',
    })
    await subject.closeLocal('session-1', 'close')
    await expect(subject.cleanupTask(1017)).resolves.toEqual({ status: 'already-cleaned' })
  })

  it('rejects invalid numeric Task IDs', async () => {
    await expect(manager().cleanupTask(0)).rejects.toThrow(/正整数/)
  })
})
