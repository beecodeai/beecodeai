/**
 * Verifies directory-backed Task storage and Workdir Cache on a real ext4 mount.
 *
 * Run with an isolated mounted ext4 directory:
 * BEECODEAI_DIR=/path/on/ext4 npm run verify:task-storage-ext4
 */

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getDiskCapacityService } from '../src/resources/disk-capacity'
import { cleanupTaskStorage } from '../src/services/task-cleanup'
import { taskRoot, tasksRoot } from '../src/services/task-paths'
import { ensureTaskSubvolume, resolveTaskStorageBackend } from '../src/services/task-subvolume'
import {
  hydrateWorkdirCache,
  type PreparedWorkdirCache,
  WorkdirCacheCapacityError,
} from '../src/services/workdir-cache'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function main(): Promise<void> {
  const dataRoot = process.env.BEECODEAI_DIR
  assert(dataRoot, 'BEECODEAI_DIR must name an isolated mounted ext4 directory')
  await mkdir(dataRoot, { recursive: true })
  assert(
    execFileSync('/usr/bin/findmnt', ['-n', '-o', 'FSTYPE', '-T', dataRoot], {
      encoding: 'utf8',
    }).trim() === 'ext4',
    'BEECODEAI_DIR is not on ext4',
  )
  assert(
    (await resolveTaskStorageBackend({ targetPath: tasksRoot() })) === 'directory',
    'ext4 did not select directory Task storage',
  )

  const taskId = Date.now()
  const root = taskRoot(taskId)
  const cacheRoot = join(dataRoot, '.verify-workdir-cache')
  const source = join(cacheRoot, 'workdir-cache', 'entry', 'outputs', 'cache-output')
  const prepared: PreparedWorkdirCache = {
    repoCacheRoot: cacheRoot,
    entries: [
      {
        id: 'entry',
        cwd: 'pkg',
        command: 'true',
        inputs: [],
        inputCommands: [],
        outputs: ['cache-output'],
      },
    ],
  }
  const workdir = join(root, 'workdirs', 'agent-a')
  const destination = join(workdir, 'pkg', 'cache-output')
  const filler = join(dataRoot, '.verify-capacity-filler')

  try {
    assert((await ensureTaskSubvolume(taskId)).kind === 'missing', 'ext4 Task should start missing')
    await mkdir(workdir, { recursive: true })
    await mkdir(source, { recursive: true })
    await writeFile(join(source, 'payload.bin'), Buffer.alloc(4 * 1024 * 1024, 0x5a))

    await hydrateWorkdirCache(workdir, prepared)
    assert(existsSync(join(destination, 'payload.bin')), 'ext4 cache hydrate failed')
    await rm(destination, { recursive: true, force: true })

    // 这台机器是共享的：填盘期间别的进程可能释放空间。只按一次读数留 2 MiB 余量时，
    // 并发释放几 MB 就会让限制失效（2026-12-16 夜间实测「capacity-limited hydrate unexpectedly succeeded」）。
    // 按实测反复补，直到这块盘确实低于 block 阈值。
    const payloadBytes = 4 * 1024 * 1024
    let fillerBytes = 0
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const capacity = await getDiskCapacityService().read()
      const reserveBytes = capacity.totalBytes * ((100 - capacity.blockPercent) / 100)
      if (capacity.availableBytes - payloadBytes < reserveBytes) break
      fillerBytes += Math.ceil(capacity.availableBytes - reserveBytes + 1024 * 1024)
      execFileSync('/usr/bin/fallocate', ['-l', String(fillerBytes), filler])
    }
    assert(fillerBytes > 0, 'ext4 verifier mount is too full before capacity scenario')
    const filled = await getDiskCapacityService().read()
    const filledReserve = filled.totalBytes * ((100 - filled.blockPercent) / 100)
    assert(
      filled.availableBytes - payloadBytes < filledReserve,
      'capacity filler could not push the mount below the block threshold',
    )

    try {
      await hydrateWorkdirCache(workdir, prepared)
      throw new Error('capacity-limited hydrate unexpectedly succeeded')
    } catch (error) {
      assert(error instanceof WorkdirCacheCapacityError, String(error))
      assert(!existsSync(destination), 'capacity rejection left a partial destination')
    }

    assert((await cleanupTaskStorage(taskId)).status === 'cleaned', 'ext4 cleanup was not cleaned')
    assert(!existsSync(root), 'ext4 Task root remains after cleanup')
  } finally {
    await rm(filler, { force: true })
    await rm(cacheRoot, { recursive: true, force: true })
    if (existsSync(root)) await cleanupTaskStorage(taskId)
  }

  console.log('Task storage ext4 verification passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
