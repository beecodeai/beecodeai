import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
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

  it('stops a preparing Session before deleting the Task root', async () => {
    const subject = manager()
    await subject.ensure({ sessionId: 434159, taskId: 1017, agentId: 529838 })
    await expect(subject.cleanupTask(1017)).resolves.toEqual({ status: 'already-cleaned' })
    expect(subject.listRuntimeSessionIds()).toEqual([])
  })

  it('keeps the Task root when a Session stop fails', async () => {
    const task = taskRoot(1017)
    await mkdir(task, { recursive: true })
    const subject = new SessionManager({
      prepare: async () => ({
        close: async () => {
          throw new Error('close failed')
        },
        status: () => 'idle' as const,
      }),
    })
    await subject.ensure({ sessionId: 434159, taskId: 1017, agentId: 529838 })
    await subject.waitForBackground(434159)
    await expect(subject.cleanupTask(1017)).rejects.toThrow('close failed')
    expect(await exists(task)).toBe(true)
  })

  it('returns a diagnostic RPC error when workspace cleanup fails', async () => {
    const task = taskRoot(1017)
    await mkdir(tasksRoot(), { recursive: true })
    await writeFile(task, 'not a directory')

    await expect(manager().cleanupTask(1017)).rejects.toMatchObject({
      code: 'TaskCleanupFailed',
      message: expect.stringContaining('任务 1017 工作目录清理失败：'),
    })
  })

  it.skipIf(process.getuid?.() === 0)(
    'surfaces the classified cleanup reason in RpcError.data',
    async () => {
      const task = taskRoot(1017)
      const blocked = join(task, 'workdirs', 'agent-a', 'blocked')
      await mkdir(blocked, { recursive: true })
      await writeFile(join(blocked, 'file.txt'), 'x')
      await chmod(blocked, 0o000)
      try {
        await expect(manager().cleanupTask(1017)).rejects.toMatchObject({
          code: 'TaskCleanupFailed',
          data: { reasonCode: 'permission-denied' },
        })
      } finally {
        await chmod(blocked, 0o700).catch(() => undefined)
      }
    },
  )

  it('rejects invalid numeric Task IDs', async () => {
    await expect(manager().cleanupTask(0)).rejects.toThrow(/正整数/)
  })
})
