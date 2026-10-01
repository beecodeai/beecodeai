import { type ChildProcess, spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'

const children: ChildProcess[] = []

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGTERM')
})

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => resolve(typeof address === 'object' && address ? address.port : 0))
    })
    server.on('error', reject)
  })
}

async function waitFor(url: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      if ((await fetch(url, { method: 'POST' })).ok) return
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`Timed out waiting for ${url}`)
}

describe('production acceptance fake Server', () => {
  it('seeds only the central objects needed by the Android BPR 5 core paths', async () => {
    const port = await freePort()
    const child = spawn(process.execPath, ['tests/e2e/fake-computer-server.mjs'], {
      env: {
        ...process.env,
        FAKE_SERVER_PORT: String(port),
        FAKE_SERVER_HOST: '127.0.0.1',
        FAKE_SERVER_ACCEPTANCE: '1',
      },
      stdio: 'ignore',
    })
    children.push(child)
    const base = `http://127.0.0.1:${port}`
    await waitFor(`${base}/api/server/health`)

    const post = async (path: string, body: object = {}) => {
      const response = await fetch(`${base}/api/${path}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer fake-session',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      })
      expect(response.status, path).toBe(200)
      return await response.json()
    }

    expect(await post('collection/list')).toEqual({
      items: [expect.objectContaining({ id: 101, name: 'BPR 5 验收清单' })],
    })
    expect(await post('memory/list', { userId: 801, kind: 'quote', status: 'all' })).toEqual({
      items: [
        expect.objectContaining({
          id: 1,
          kind: 'quote',
          status: 'verified',
          content: '中心 Memory 验收数据',
        }),
      ],
    })
    const wrongUsage = await fetch(`${base}/api/usage/generate`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer fake-session',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ computerId: 999, days: 7 }),
    })
    expect(wrongUsage.status).toBe(400)
    expect(await post('usage/generate', { computerId: 901, days: 7 })).toEqual(
      expect.objectContaining({ taskUsage: [expect.objectContaining({ taskId: 601 })] }),
    )
    const resetRequests = await fetch(`${base}/__test/reset-requests`, { method: 'POST' })
    expect(resetRequests.status).toBe(200)
    expect(await resetRequests.json()).toEqual({ ok: true })
    const requestEvidence = await fetch(`${base}/__test/requests`)
    expect(await requestEvidence.json()).toEqual([
      expect.objectContaining({ method: 'GET', path: '/__test/requests' }),
    ])
    expect(await post('task/get', { id: 601 })).toEqual(
      expect.objectContaining({
        description: expect.stringContaining(
          'mention://attachment/20260815/0198a123-4567-7890-abcd-ef0123456789.txt',
        ),
      }),
    )

    const attachmentRef = 'mention://attachment/20260815/0198a123-4567-7890-abcd-ef0123456789.txt'
    const canonicalAttachmentUrl = `${base}/api/attachment/20260815/0198a123-4567-7890-abcd-ef0123456789.txt`
    const canonicalAttachment = await fetch(canonicalAttachmentUrl, {
      headers: { authorization: 'Bearer fake-session' },
    })
    expect(canonicalAttachment.status).toBe(401)

    const { accessPath } = await post('file/createAccessUrl', { ref: attachmentRef })
    const attachment = await fetch(new URL(accessPath, base))
    expect(new URL(accessPath, base).pathname).toBe(
      '/api/attachment/20260815/0198a123-4567-7890-abcd-ef0123456789.txt',
    )
    expect(attachment.status).toBe(200)
    expect(attachment.headers.get('content-type')).toBe('text/plain')
    expect(attachment.headers.get('content-length')).toBe('38')
    expect(await attachment.text()).toContain('central Attachment')
  })
})
