import { createServer, get, type Server } from 'node:http'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import type { ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  )
})

async function listen(app: Hono): Promise<string> {
  const server = createServer(toNodeHandler(app, {} as ServerDependencies))
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing server address')
  return `http://127.0.0.1:${address.port}`
}

describe('HTTP bridge response streaming', () => {
  it('aborts the Hono request when the HTTP client disconnects before response headers', async () => {
    let handlerStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      handlerStarted = resolve
    })
    let requestAborted = false
    const app = new Hono().get('/pending', async (ctx) => {
      handlerStarted?.()
      await new Promise<void>((resolve) => {
        ctx.req.raw.signal.addEventListener(
          'abort',
          () => {
            requestAborted = true
            resolve()
          },
          { once: true },
        )
      })
      return new Response(null, { status: 499 })
    })
    const base = await listen(app)

    const request = get(`${base}/pending`)
    request.on('error', () => undefined)
    await started
    request.destroy()

    await expect.poll(() => requestAborted).toBe(true)
  })

  it('backpressures the Web stream when the HTTP client pauses', async () => {
    const chunkCount = 32
    let produced = 0
    const app = new Hono().get(
      '/stream',
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (produced === chunkCount) {
                controller.close()
                return
              }
              produced += 1
              controller.enqueue(new Uint8Array(1024 * 1024))
            },
          }),
        ),
    )
    const base = await listen(app)

    await new Promise<void>((resolve, reject) => {
      get(`${base}/stream`, (response) => {
        response.once('data', () => {
          response.pause()
          setTimeout(() => {
            try {
              expect(produced).toBeLessThan(chunkCount)
              response.resume()
            } catch (error) {
              reject(error)
            }
          }, 50)
        })
        response.on('end', resolve)
        response.on('error', reject)
      }).on('error', reject)
    })
    expect(produced).toBe(chunkCount)
  })

  it('cancels the Web stream when the HTTP client disconnects', async () => {
    let cancelled = false
    const app = new Hono().get(
      '/stream',
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(new Uint8Array(1024 * 1024))
            },
            cancel() {
              cancelled = true
            },
          }),
        ),
    )
    const base = await listen(app)

    await new Promise<void>((resolve, reject) => {
      get(`${base}/stream`, (response) => {
        response.once('data', () => {
          response.destroy()
          resolve()
        })
        response.on('error', reject)
      }).on('error', reject)
    })

    await expect.poll(() => cancelled).toBe(true)
  })
})
