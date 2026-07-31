import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const OLD = 1_000
const NOW = 10_000

describe('runUploadCleanup', () => {
  let dir: string
  let previousEnv: NodeJS.ProcessEnv

  beforeEach(() => {
    vi.resetModules()
    previousEnv = { ...process.env }
    dir = mkdtempSync(join(tmpdir(), 'beecodeai-upload-cleaner-'))
    process.env.BEECODEAI_ENV = 'dev'
    process.env.BEECODEAI_DIR = dir
    process.env.BEECODEAI_DB_PATH = join(dir, 'test.db')
    process.env.BEECODEAI_UPLOAD_TTL_MS = '1000'
  })

  afterEach(async () => {
    vi.doUnmock('../../src/db/database.js')
    vi.resetModules()
    const { closeDatabase } = await import('../../src/db/database.js')
    closeDatabase()
    process.env = previousEnv
    rmSync(dir, { recursive: true, force: true })
  })

  async function oldUpload(name: string): Promise<string> {
    const path = join(dir, 'uploads', '20260731', name)
    await mkdir(join(dir, 'uploads', '20260731'), { recursive: true })
    writeFileSync(path, 'artifact')
    utimesSync(path, OLD / 1000, OLD / 1000)
    return path
  }

  it('retains exact task-description and comment references while removing only expired unreferenced uploads', async () => {
    const { getDatabase } = await import('../../src/db/database.js')
    const { createTask } = await import('../../src/db/tasks.js')
    const { taskEvents, tasks } = await import('../../src/db/schema.js')
    const { eq } = await import('drizzle-orm')
    const db = getDatabase()
    const task = createTask(db, { repo_id: 'uploads', title: 'attachments' })
    db.update(tasks)
      .set({ description: '[task](attachment://20260731/task.bin)' })
      .where(eq(tasks.id, task.id))
      .run()
    db.insert(taskEvents)
      .values({
        taskId: task.id,
        type: 'comment',
        authorType: 'human',
        createdAt: NOW,
        content: '[comment](attachment://20260731/comment.bin)',
      })
      .run()

    const taskFile = await oldUpload('task.bin')
    const commentFile = await oldUpload('comment.bin')
    const prefixOnly = await oldUpload('comment.bin.bak')
    const unreferenced = await oldUpload('unreferenced.bin')

    const { runUploadCleanup } = await import('../../src/services/upload-cleaner.js')
    await runUploadCleanup(NOW)

    expect(existsSync(taskFile)).toBe(true)
    expect(existsSync(commentFile)).toBe(true)
    expect(existsSync(prefixOnly)).toBe(false)
    expect(existsSync(unreferenced)).toBe(false)
  })

  it('removes a stale interrupted uploading file after the TTL', async () => {
    const uploading = await oldUpload('interrupted.uploading')
    const fresh = join(dir, 'uploads', '20260731', 'active.uploading')
    writeFileSync(fresh, 'active')
    const { runUploadCleanup } = await import('../../src/services/upload-cleaner.js')

    await runUploadCleanup(NOW)

    expect(existsSync(uploading)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
  })

  it('fails closed with zero deletion when reference-set construction fails', async () => {
    const unreferenced = await oldUpload('would-delete.bin')
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.doMock('../../src/db/database.js', () => ({
      getDatabase: () => {
        throw new Error('database unavailable')
      },
    }))
    const { runUploadCleanup } = await import('../../src/services/upload-cleaner.js')

    await runUploadCleanup(NOW)

    expect(existsSync(unreferenced)).toBe(true)
    expect(error).toHaveBeenCalledWith(
      '[upload-cleaner] failed to build reference set; preserving all uploads',
      expect.any(Error),
    )
    error.mockRestore()
  })
})
