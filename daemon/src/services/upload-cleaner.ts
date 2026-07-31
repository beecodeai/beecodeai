import { readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { getDatabase } from '../db/database'
import { taskEvents, tasks } from '../db/schema'
import { getBeecodeaiDir, getUploadTtlMs } from '../env-config'
import { extractAttachmentRelpaths } from '../utils/markdown-attachments'

let timer: ReturnType<typeof setInterval> | null = null

export function startUploadCleaner(intervalMs: number): void {
  if (timer || getUploadTtlMs() <= 0) return
  timer = setInterval(() => void runUploadCleanup(Date.now()), intervalMs)
}

export function stopUploadCleaner(): void {
  if (timer) clearInterval(timer)
  timer = null
}

/** Delete only expired upload objects that no persisted task text references. */
export async function runUploadCleanup(now: number): Promise<void> {
  const ttl = getUploadTtlMs()
  if (ttl <= 0) return
  let referenced: Set<string>
  try {
    const db = getDatabase()
    referenced = new Set([
      ...db
        .select({ content: tasks.description })
        .from(tasks)
        .all()
        .flatMap((row) => extractAttachmentRelpaths(row.content)),
      ...db
        .select({ content: taskEvents.content })
        .from(taskEvents)
        .all()
        .flatMap((row) => extractAttachmentRelpaths(row.content ?? '')),
    ])
  } catch (error) {
    console.error('[upload-cleaner] failed to build reference set; preserving all uploads', error)
    return
  }
  const root = join(getBeecodeaiDir(), 'uploads')
  let dates: string[]
  try {
    dates = await readdir(root)
  } catch {
    return
  }
  for (const date of dates) {
    let names: string[]
    try {
      names = await readdir(join(root, date))
    } catch {
      continue
    }
    for (const name of names) {
      // Interrupted request cleanup owns these temporary files.  A TTL sweep
      // must never race it or turn an active upload into a final deletion.
      if (name.endsWith('.uploading')) continue
      const relativePath = `${date}/${name}`
      if (referenced.has(relativePath)) continue
      const path = join(root, date, name)
      try {
        if ((await stat(path)).mtimeMs + ttl < now) await rm(path, { force: true })
      } catch (error) {
        console.error(`[upload-cleaner] preserving ${relativePath} after cleanup error`, error)
      }
    }
  }
}
