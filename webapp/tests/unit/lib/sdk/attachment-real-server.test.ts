// @vitest-environment node

import { mkdtempSync, rmSync } from 'node:fs'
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

  it('uploads, gets by row id, comments with canonical ref, and reads exact bytes over POST', async () => {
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
    const post = async (method: string, body: Record<string, unknown>) => {
      const response = await fetch(`${baseUrl}/api/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      expect(response.status).toBe(200)
      return (await response.json()) as Record<string, unknown>
    }
    await post('repo/create', { id: 'repo', repoType: 'git', gitUrl: 'git@example/repo.git' })
    const task = await post('task/create', { repoId: 'repo', title: 'Attachment Task' })
    const taskId = String(task.id)
    const client = new SdkClient({ url: baseUrl, logger: silentLogger })
    const expected = new Uint8Array([0, 1, 255, 2])

    const attachment = await client.attachment.upload({
      taskId,
      file: new File([expected], 'bytes.bin', { type: 'application/octet-stream' }),
    })
    expect(attachment).toEqual({
      id: expect.any(String),
      attachmentRef: expect.stringMatching(/^attachment:\/\//),
      filename: 'bytes.bin',
      mediaType: 'application/octet-stream',
      sizeBytes: expected.length,
    })
    await expect(client.attachment.get(attachment.id)).resolves.toEqual(attachment)

    await client.comment.create({ taskId, content: `[bytes](${attachment.attachmentRef})` })
    const events = (await post('task/getEvents', { taskId })).items as Array<
      Record<string, unknown>
    >
    expect(events.at(-1)).toMatchObject({
      type: 'comment',
      content: `[bytes](${attachment.attachmentRef})`,
    })

    const downloaded = await client.attachment.read(taskId, attachment.attachmentRef)
    expect(downloaded.filename).toBe('bytes.bin')
    expect(new Uint8Array(await downloaded.blob.arrayBuffer())).toEqual(expected)
  })
})
