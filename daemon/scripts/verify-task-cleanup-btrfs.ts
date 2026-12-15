/**
 * Verifies complete Task-root cleanup against a real Btrfs filesystem.
 *
 * Run with an isolated Btrfs-backed BEECODEAI_DIR:
 * BEECODEAI_DIR=/path/on/btrfs npm run verify:task-cleanup-btrfs
 */

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanupTaskStorage } from '../src/services/task-cleanup'
import { taskRoot, tasksRoot } from '../src/services/task-paths'
import { ensureTaskSubvolume, inspectTaskStorage } from '../src/services/task-subvolume'
import { copyTree } from '../src/services/workdir-cache'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

let taskSequence = 0

function testTaskId(): number {
  taskSequence += 1
  return Date.now() + taskSequence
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

async function createNestedSubvolumes(root: string): Promise<void> {
  const parent = join(root, 'workdirs', 'nested-parent')
  const child = join(parent, 'nested-child')
  await mkdir(join(parent, '..'), { recursive: true })
  execFileSync('/usr/bin/btrfs', ['subvolume', 'create', parent], { stdio: 'pipe' })
  execFileSync('/usr/bin/btrfs', ['subvolume', 'create', child], { stdio: 'pipe' })
  await writeFile(join(child, 'nested.txt'), 'nested data')
}

function verifyRestartRecognition(taskId: number, expectedRootId: number): void {
  execFileSync(
    process.execPath,
    [
      ...process.execArgv,
      fileURLToPath(import.meta.url),
      'inspect-after-restart',
      String(taskId),
      String(expectedRootId),
    ],
    { env: process.env, stdio: 'pipe' },
  )
}

async function inspectAfterRestart(taskId: number, expectedRootId: number): Promise<void> {
  const storage = await inspectTaskStorage(taskId)
  assert(storage.kind === 'subvolume', `restart inspect returned ${storage.kind}`)
  assert(storage.subvolumeId === expectedRootId, 'restart inspect rootid mismatch')
}

async function verifySubvolume(): Promise<void> {
  const taskId = testTaskId()
  const [storage, concurrentStorage] = await Promise.all([
    ensureTaskSubvolume(taskId),
    ensureTaskSubvolume(taskId),
  ])
  assert(storage.kind === 'subvolume', `expected Btrfs subvolume, got ${storage.kind}`)
  assert(
    concurrentStorage.kind === 'subvolume' && concurrentStorage.subvolumeId === storage.subvolumeId,
    'concurrent ensure did not converge on one Task subvolume',
  )

  const root = taskRoot(taskId)
  const owner = await lstat(root)
  assert(owner.uid === process.getuid?.(), `Task subvolume owner uid is ${owner.uid}`)
  assert(owner.gid === process.getgid?.(), `Task subvolume owner gid is ${owner.gid}`)
  const rootId = Number(
    execFileSync('/usr/bin/btrfs', ['inspect-internal', 'rootid', root], {
      encoding: 'utf8',
    }).trim(),
  )
  assert(rootId === storage.subvolumeId, 'Task subvolume rootid mismatch')
  verifyRestartRecognition(taskId, rootId)
  await writeTaskData(root)
  await createNestedSubvolumes(root)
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

async function verifyDirectoryOnBtrfs(): Promise<void> {
  const taskId = testTaskId()
  const root = taskRoot(taskId)
  await writeTaskData(root)
  await createNestedSubvolumes(root)
  assert(
    (await inspectTaskStorage(taskId)).kind === 'directory',
    'directory was not identified as directory',
  )
  assert(
    (await cleanupTaskStorage(taskId)).status === 'cleaned',
    'directory cleanup was not cleaned',
  )
  assert(!existsSync(root), 'directory Task root remains after cleanup')
}

async function verifySymlink(): Promise<void> {
  const taskId = testTaskId()
  const root = taskRoot(taskId)
  const external = join(tasksRoot(), `${taskId}-external`)
  await mkdir(external, { recursive: true })
  await writeFile(join(external, 'keep.txt'), 'must survive')
  await symlink(external, root, 'dir')
  try {
    // cleanup 删除符号链接入口本身、不跟随目标（与 task-cleanup 单测同一契约）。
    assert(
      (await cleanupTaskStorage(taskId)).status === 'cleaned',
      'symlink Task root cleanup was not cleaned',
    )
    assert(!existsSync(root), 'symlink Task root remains after cleanup')
    assert(existsSync(join(external, 'keep.txt')), 'symlink cleanup removed external data')
    assert(
      (await cleanupTaskStorage(taskId)).status === 'already-cleaned',
      'symlink retry was not already-cleaned',
    )
  } finally {
    await rm(root, { force: true })
    await rm(external, { recursive: true, force: true })
  }
}

async function verifyWorkdirCacheReflink(): Promise<void> {
  const taskId = testTaskId()
  const storage = await ensureTaskSubvolume(taskId)
  assert(storage.kind === 'subvolume', `expected Btrfs subvolume, got ${storage.kind}`)
  const root = taskRoot(taskId)
  const source = join(tasksRoot(), `.verify-cache-source-${taskId}`)
  const destination = join(root, 'workdirs', 'agent-a', 'cache-output')
  await mkdir(source, { recursive: true })
  await writeFile(join(source, 'payload.bin'), Buffer.alloc(8 * 1024 * 1024, 0x5a))
  try {
    await copyTree(source, destination)
    const output = execFileSync(
      '/usr/bin/btrfs',
      ['filesystem', 'du', '-s', '--raw', destination],
      {
        encoding: 'utf8',
      },
    )
    const line = output.trim().split('\n').at(-1)
    const exclusiveBytes = Number(line?.trim().split(/\s+/)[1])
    assert(exclusiveBytes === 0, `expected reflink exclusive bytes 0, got ${exclusiveBytes}`)
    assert((await cleanupTaskStorage(taskId)).status === 'cleaned', 'cache Task cleanup failed')
    assert(!existsSync(root), 'cache Task root remains after cleanup')
  } finally {
    await rm(source, { recursive: true, force: true })
    if (existsSync(root)) await cleanupTaskStorage(taskId)
  }
}

async function main(): Promise<void> {
  assert(process.env.BEECODEAI_DIR, 'BEECODEAI_DIR must name an isolated Btrfs-backed directory')
  if (process.argv[2] === 'inspect-after-restart') {
    await inspectAfterRestart(Number(process.argv[3]), Number(process.argv[4]))
    return
  }
  await verifySubvolume()
  await verifyWorkdirCacheReflink()
  await verifyDirectoryOnBtrfs()
  await verifySymlink()
  console.log('Task cleanup Btrfs verification passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
