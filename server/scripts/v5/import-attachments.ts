import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { ATTACHMENT_MAX_BYTES } from '../../src/attachment-limits.js'
import { attachmentRelativePath, parseAttachmentRef } from '../../src/attachment-ref.js'
import { isDroppedEventType } from './import-mapping.js'
import { extractV5AttachmentRefs } from './import-text.js'
import type { ImportContext, ImportRows, SourceRow } from './import-types.js'
import { stringValue } from './import-types.js'

interface UploadFile {
  relativePath: string
  absolutePath: string
  sizeBytes: number
}

const MEDIA_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  txt: 'text/plain',
  md: 'text/markdown',
  html: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  csv: 'text/csv',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  py: 'text/x-python',
  ts: 'text/x-typescript',
  json: 'application/json',
  pdf: 'application/pdf',
  zip: 'application/zip',
  mp4: 'video/mp4',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function listFiles(root: string): UploadFile[] {
  const files: UploadFile[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile())
        files.push({
          relativePath: relative(root, path).replaceAll('\\', '/'),
          absolutePath: path,
          sizeBytes: statSync(path).size,
        })
    }
  }
  walk(root)
  return files
}

export function collectAttachmentRefs(ctx: ImportContext): Map<string, string> {
  const refs = new Map<string, string>()
  for (const task of ctx.source
    .prepare('SELECT id,description FROM tasks ORDER BY created_at,id')
    .iterate() as Iterable<SourceRow>)
    for (const ref of extractV5AttachmentRefs(stringValue(task.description ?? '')))
      if (!refs.has(ref)) refs.set(ref, stringValue(task.id))
  for (const event of ctx.source
    .prepare('SELECT task_id,type,content FROM task_events WHERE content IS NOT NULL ORDER BY id')
    .iterate() as Iterable<SourceRow>) {
    if (isDroppedEventType(stringValue(event.type))) continue
    for (const ref of extractV5AttachmentRefs(stringValue(event.content)))
      if (!refs.has(ref)) refs.set(ref, stringValue(event.task_id))
  }
  return refs
}

function findUploads(roots: string[]): UploadFile[] {
  const selected = new Map<string, UploadFile>()
  for (const root of roots)
    for (const file of listFiles(root))
      if (!selected.has(file.relativePath)) selected.set(file.relativePath, file)
  return [...selected.values()]
}

export function buildAttachmentRows(
  ctx: ImportContext,
  rows: ImportRows,
  options: { uploadsDirs: string[]; attachmentDir: string },
): void {
  const refs = collectAttachmentRefs(ctx)
  const files = findUploads(options.uploadsDirs)
  const byRef = new Map(files.map((file) => [file.relativePath, file]))
  ctx.report.attachments.filesFound = files.length
  mkdirSync(options.attachmentDir, { recursive: true })
  for (const [ref, oldTaskId] of refs) {
    const file = byRef.get(ref)
    if (!file) {
      ctx.report.attachments.missing += 1
      ctx.report.attachments.missingRefs.push(ref)
      continue
    }
    if (file.sizeBytes > ATTACHMENT_MAX_BYTES) {
      ctx.report.attachments.oversized += 1
      ctx.report.attachments.oversizedRefs.push(ref)
      ctx.report.attachments.oversizedSizeBytes[ref] = file.sizeBytes
      continue
    }
    let location: ReturnType<typeof parseAttachmentRef>
    try {
      location = parseAttachmentRef(`mention://attachment/${ref}`)
    } catch {
      ctx.report.attachments.missing += 1
      ctx.report.attachments.missingRefs.push(ref)
      continue
    }
    const taskId = ctx.maps.tasks.get(oldTaskId)
    if (taskId === undefined)
      throw new Error(`Attachment ${ref} references unmapped task ${oldTaskId}`)
    const destination = join(options.attachmentDir, attachmentRelativePath(location))
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(file.absolutePath, destination)
    const sourceHash = sha256(file.absolutePath)
    const targetHash = sha256(destination)
    const targetSize = statSync(destination).size
    if (targetSize !== file.sizeBytes || targetHash !== sourceHash)
      throw new Error(`Attachment verification failed: ${ref}`)
    rows.attachments.push({
      id: location.id,
      taskId,
      filename: `${location.id}.${location.extension}`,
      extension: location.extension,
      mediaType: MEDIA_TYPES[location.extension] ?? 'application/octet-stream',
      sizeBytes: file.sizeBytes,
      createdAt: new Date(
        `${location.date.slice(0, 4)}-${location.date.slice(4, 6)}-${location.date.slice(6, 8)}T00:00:00.000Z`,
      ).getTime(),
    })
    ctx.report.attachments.sha256[ref] = targetHash
    ctx.report.attachments.imported += 1
  }
  for (const file of files) if (!refs.has(file.relativePath)) ctx.report.attachments.orphans += 1
}
