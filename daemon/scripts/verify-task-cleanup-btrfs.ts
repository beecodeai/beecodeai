/**
 * Verifies complete Task-root cleanup against a real Btrfs filesystem.
 *
 * Run with an isolated Btrfs-backed BEECODEAI_DIR:
 * BEECODEAI_DIR=/path/on/btrfs npm run verify:task-cleanup-btrfs
 */

import { existsSync } from 'node:fs'
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanupTaskStorage } from '../src/services/task-cleanup'
import { taskRoot, tasksRoot } from '../src/services/task-paths'
import { ensureTaskSubvolume, inspectTaskStorage } from '../src/services/task-subvolume'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function testTaskId(scenario: string): string {
  return `verify-task-cleanup-${scenario}-${process.pid}-${Date.now()}`
}

async function writeTaskData(root: string): Promise<void> {
  for (const relative of [
    'workdirs/agent-a/file.txt',
    'sessions/session.sqlite',
    'credentials/credential.env',
    'referenced-repos/repo-a/repo.txt',
    'other-private-data.txt',
  ]) {
    const path = join(root, relative)
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, relative)
  }
}

async function verifySubvolume(): Promise<void> {
  const taskId = testTaskId('subvolume')
  const storage = await ensureTaskSubvolume(taskId)
  assert(storage.kind === 'subvolume', `expected Btrfs subvolume, got ${storage.kind}`)

  const root = taskRoot(taskId)
  await writeTaskData(root)
  assert(
    (await cleanupTaskStorage(taskId)).status === 'cleaned',
    'subvolume cleanup was not cleaned',
  )
  assert(!existsSync(root), 'subvolume Task root remains after cleanup')
  assert(
    (await cleanupTaskStorage(taskId)).status === 'already-cleaned',
    'subvolume retry was not already-cleaned',
  )
}

async function verifyLegacyDirectory(): Promise<void> {
  const taskId = testTaskId('legacy')
  const root = taskRoot(taskId)
  await writeTaskData(root)
  assert(
    (await inspectTaskStorage(taskId)).kind === 'legacy',
    'directory was not identified as legacy',
  )
  assert((await cleanupTaskStorage(taskId)).status === 'cleaned', 'legacy cleanup was not cleaned')
  assert(!existsSync(root), 'legacy Task root remains after cleanup')
}

async function verifySymlink(): Promise<void> {
  const taskId = testTaskId('symlink')
  const root = taskRoot(taskId)
  const external = join(tasksRoot(), `${taskId}-external`)
  await mkdir(external, { recursive: true })
  await writeFile(join(external, 'keep.txt'), 'must survive')
  await symlink(external, root, 'dir')
  try {
    await cleanupTaskStorage(taskId)
    throw new Error('symlink cleanup unexpectedly succeeded')
  } catch (error) {
    assert(error instanceof Error && error.message.includes('symbolic link'), String(error))
    assert(existsSync(join(external, 'keep.txt')), 'symlink cleanup removed external data')
  } finally {
    await rm(root, { force: true })
    await rm(external, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  assert(process.env.BEECODEAI_DIR, 'BEECODEAI_DIR must name an isolated Btrfs-backed directory')
  assert(
    process.env.BEECODEAI_TASK_BTRFS_SUBVOLUMES_ENABLED === '1',
    'BEECODEAI_TASK_BTRFS_SUBVOLUMES_ENABLED must be 1',
  )
  await verifySubvolume()
  await verifyLegacyDirectory()
  await verifySymlink()
  console.log('Task cleanup Btrfs verification passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
