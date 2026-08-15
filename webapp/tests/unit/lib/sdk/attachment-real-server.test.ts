// @vitest-environment node

import { mkdtempSync, rmSync } from 'node:fs'
import { get as httpGet } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SdkClient } from '@/lib/sdk/client.js'
import type { Logger } from '@/lib/sdk/logger.js'
import { BeeCodeAIServer } from '../../../../../server/src/server.js'

const silentLogger: Logger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
}

describe('Web Attachment SDK against a real Server', () => {
  let server: BeeCodeAIServer | undefined
  let root: string | undefined

  afterEach(async () => {
    await server?.stop()
    if (root) rmSync(root, { recursive: true, force: true })
  })

  it('uploads, gets by row id, comments with canonical ref, and reads exact bytes over GET', async () => {
    root = mkdtempSync(join(tmpdir(), 'web-attachment-real-server-'))
    server = new BeeCodeAIServer({
      host: '127.0.0.1',
      port: 0,
      databasePath: join(root, 'server.db'),
      attachmentDir: join(root, 'attachments'),
      schedulerIntervalMs: 60_000,
      cleanerIntervalMs: 60_000,
    })
    const address = await server.start()
    const baseUrl = `http://127.0.0.1:${address.port}`
    const client = new SdkClient({ url: baseUrl, logger: silentLogger })
    await client.repo.create({
      id: 'repo',
      repoType: 'git',
      gitUrl: 'git@example/repo.git',
    })
    const task = await client.task.create({
      repoId: 'repo',
      title: 'Attachment Task',
    })
    const taskId = task.id
    const expected = new Uint8Array([0, 1, 255, 2])

    const attachment = await client.attachment.upload({
      taskId,
      file: new File([expected], 'bytes.bin', {
        type: 'application/octet-stream',
      }),
    })
    expect(attachment).toEqual({
      id: expect.any(String),
      attachmentRef: expect.stringMatching(/^attachment:\/\//),
      filename: 'bytes.bin',
      mediaType: 'application/octet-stream',
      sizeBytes: expected.length,
    })
    await expect(client.attachment.get(attachment.id)).resolves.toEqual(attachment)

    await client.comment.create({
      taskId,
      content: `[bytes](${attachment.attachmentRef})`,
    })
    const events = await client.task.getEvents({ taskId })
    expect(events.at(-1)).toMatchObject({
      type: 'comment',
      content: `[bytes](${attachment.attachmentRef})`,
    })

    const browserUrl = new URL(client.attachment.downloadUrl(attachment.attachmentRef))
    expect([...browserUrl.searchParams.keys()]).toEqual([])
    expect(browserUrl.pathname).toBe(
      `/api/attachment/${attachment.attachmentRef.slice('attachment://'.length)}`,
    )
    const browserDownload = await new Promise<{
      status: number
      bytes: Buffer
    }>((resolve, reject) => {
      httpGet(browserUrl, (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            bytes: Buffer.concat(chunks),
          }),
        )
        response.on('error', reject)
      }).on('error', reject)
    })
    expect(browserDownload.status).toBe(200)
    expect(new Uint8Array(browserDownload.bytes)).toEqual(expected)

    const downloaded = await client.attachment.read(attachment.attachmentRef)
    expect(downloaded.headers.get('content-type')).toBe('application/octet-stream')
    expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(expected)
  })
})
