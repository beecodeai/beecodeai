import { describe, expect, it } from 'vitest'
import { TunnelDuplex, type TunnelSocket } from '../../src/transport/tunnel-duplex'

/**
 * 确定性 fake：send 会累计 bufferedAmount，drain 由测试显式控制，
 * 用来验证「高于高水位时绝不 send、write 回调延后」这条背压不变量。
 */
class FakeTunnelSocket implements TunnelSocket {
  binaryType = 'arraybuffer'
  readyState = 1
  bufferedAmount = 0
  readonly sent: Buffer[] = []
  pauseCount = 0
  resumeCount = 0
  closeCount = 0
  closedCode: number | undefined
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: ((event: { code: number; reason: string; wasClean?: boolean }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  private paused = false
  /** 设为 true 时，send 会在超水位时抛错，用来抓「违反背压」的实现。 */
  assertNeverAboveHigh = false
  highWaterMark = 0
  maxBuffered = 0

  send(data: Uint8Array): void {
    if (this.assertNeverAboveHigh && this.bufferedAmount > this.highWaterMark)
      throw new Error('send called above high water mark')
    const buffer = Buffer.from(data)
    this.sent.push(buffer)
    this.bufferedAmount += buffer.length
    this.maxBuffered = Math.max(this.maxBuffered, this.bufferedAmount)
  }

  close(code?: number): void {
    this.closeCount += 1
    this.closedCode = code
  }

  pause(): void {
    this.pauseCount += 1
    this.paused = true
  }

  resume(): void {
    this.resumeCount += 1
    this.paused = false
  }

  get isPaused(): boolean {
    return this.paused
  }

  get sentBytes(): number {
    return this.sent.reduce((total, chunk) => total + chunk.length, 0)
  }
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

describe('TunnelDuplex inbound backpressure', () => {
  it('pauses the websocket when the readable buffer fills and resumes after a read', async () => {
    const socket = new FakeTunnelSocket()
    const bridge = new TunnelDuplex(socket, {
      highWaterMark: 1024,
      lowWaterMark: 512,
      drainPollMs: 1,
    })
    const chunk = new Uint8Array(256 * 1024)
    for (let index = 0; index < 8; index += 1) bridge.receive(chunk)
    expect(socket.pauseCount).toBe(1)
    expect(socket.isPaused).toBe(true)

    const first = new Promise<number>((resolve) => {
      bridge.stream.once('data', (data: Buffer) => resolve(data.length))
    })
    expect(await first).toBe(chunk.length)
    await tick()
    expect(socket.resumeCount).toBeGreaterThanOrEqual(1)
    expect(socket.isPaused).toBe(false)
  })

  it('preserves bytes including 0x00 and 0xff', async () => {
    const socket = new FakeTunnelSocket()
    const bridge = new TunnelDuplex(socket)
    const input = new Uint8Array([0, 255, 1, 254, 128, 0, 127])
    const received = new Promise<Buffer>((resolve) => {
      bridge.stream.once('data', (data: Buffer) => resolve(Buffer.from(data)))
    })
    bridge.receive(input)
    expect([...(await received)]).toEqual([...input])
  })

  it('signals EOF to the h2 server when the websocket closes', async () => {
    const socket = new FakeTunnelSocket()
    const bridge = new TunnelDuplex(socket)
    const ended = new Promise<void>((resolve) => {
      bridge.stream.on('end', () => resolve())
    })
    bridge.stream.resume()
    bridge.endFromSocket()
    await ended
    expect(bridge.stream.readableEnded).toBe(true)
  })
})

describe('TunnelDuplex outbound backpressure', () => {
  it('writes through when the websocket buffer is below the high water mark', async () => {
    const socket = new FakeTunnelSocket()
    const bridge = new TunnelDuplex(socket)
    let written = false
    bridge.stream.write(Buffer.from([0, 1, 2, 255]), () => {
      written = true
    })
    await tick()
    expect(written).toBe(true)
    expect(socket.sent).toHaveLength(1)
    expect([...socket.sent[0]!]).toEqual([0, 1, 2, 255])
  })

  it('defers the write callback until the websocket send buffer drains', async () => {
    const socket = new FakeTunnelSocket()
    socket.bufferedAmount = 1000
    const bridge = new TunnelDuplex(socket, {
      highWaterMark: 100,
      lowWaterMark: 50,
      drainPollMs: 1,
    })
    let written = false
    bridge.stream.write(Buffer.from('payload'), () => {
      written = true
    })
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(socket.sent).toHaveLength(0)
    expect(written).toBe(false)

    socket.bufferedAmount = 0
    await waitFor(() => written)
    expect(socket.sent).toHaveLength(1)
    expect(socket.sent[0]!.toString()).toBe('payload')
  })

  it('never sends above the high water mark and keeps a large stream bounded', async () => {
    const socket = new FakeTunnelSocket()
    const high = 64 * 1024
    socket.assertNeverAboveHigh = true
    socket.highWaterMark = high
    const bridge = new TunnelDuplex(socket, {
      highWaterMark: high,
      lowWaterMark: 16 * 1024,
      drainPollMs: 0,
    })
    const chunk = Buffer.alloc(16 * 1024, 7)
    const totalChunks = 512 // 8 MiB
    let written = 0
    const writeAll = () =>
      new Promise<void>((resolve, reject) => {
        const next = () => {
          if (written >= totalChunks) {
            resolve()
            return
          }
          written += 1
          bridge.stream.write(chunk, (error) => {
            if (error) {
              reject(error)
              return
            }
            // 模拟慢消费者：每次写入后延迟排空，制造持续背压。
            setTimeout(() => {
              socket.bufferedAmount = Math.max(0, socket.bufferedAmount - chunk.length)
            }, 0)
            next()
          })
        }
        next()
      })
    await writeAll()
    await waitFor(() => socket.sentBytes === totalChunks * chunk.length)
    expect(socket.sentBytes).toBe(totalChunks * chunk.length)
    // 上界 = 高水位 + 一个在途 chunk（发送前的判定是严格大于）。
    expect(socket.maxBuffered).toBeLessThanOrEqual(high + chunk.length)
  })

  it('fails a pending write and closes the socket when the stream is cancelled', async () => {
    const socket = new FakeTunnelSocket()
    socket.bufferedAmount = 1000
    const bridge = new TunnelDuplex(socket, {
      highWaterMark: 100,
      lowWaterMark: 50,
      drainPollMs: 1,
    })
    const errors: Error[] = []
    bridge.stream.on('error', () => {})
    bridge.stream.write(Buffer.from('x'), (error) => {
      if (error) errors.push(error)
    })
    bridge.stream.destroy(new Error('cancelled'))
    await tick()
    expect(errors).toHaveLength(1)
    expect(socket.closeCount).toBeGreaterThan(0)
  })

  it('discards writes after the websocket closes instead of failing synchronously', async () => {
    const socket = new FakeTunnelSocket()
    const bridge = new TunnelDuplex(socket)
    bridge.endFromSocket()
    const results: Array<Error | null | undefined> = []
    expect(() =>
      bridge.stream.write(Buffer.from('x'), (error) => results.push(error)),
    ).not.toThrow()
    await tick()
    expect(results).toEqual([null])
    expect(socket.sent).toHaveLength(0)
  })

  it('settles a pending write when the websocket closes', async () => {
    const socket = new FakeTunnelSocket()
    socket.bufferedAmount = 1000
    const bridge = new TunnelDuplex(socket, {
      highWaterMark: 100,
      lowWaterMark: 50,
      drainPollMs: 5,
    })
    const results: Array<Error | null | undefined> = []
    bridge.stream.write(Buffer.from('x'), (error) => results.push(error))
    expect(results).toHaveLength(0)
    bridge.endFromSocket()
    await tick()
    expect(results).toEqual([null])
  })
})
