import { Duplex } from 'node:stream'

/**
 * 隧道 WebSocket 的最小接口。Bun 1.4.2 的 ws 兼容层没有 createWebSocketStream
 * （实测抛 Not supported yet in Bun），因此必须自己把 message/send 桥接成 Duplex。
 *
 * 运行期默认实现是 Bun 原生全局 WebSocket（浏览器风格，支持 headers 构造参数、
 * pause/resume 与 bufferedAmount）；测试注入 fake 即可确定性验证背压。
 */
export interface TunnelSocket {
  binaryType: string
  readonly readyState: number
  /** 已排队但尚未写入 socket 的字节数；Bun 原生 WS 在慢消费者下会真实增长。 */
  readonly bufferedAmount: number
  /** 入站背压时 TunnelDuplex 会 pause；pause 期间收不到任何 ping/pong/close 事件。 */
  readonly isPaused: boolean
  send(data: Uint8Array): void
  close(code?: number, reason?: string): void
  /** 本地立即拆连接并派发 close，不依赖对端 FIN（半开场景）。 */
  terminate(): void
  /** 发送 WS ping 控制帧。 */
  ping(data?: string | ArrayBufferLike | ArrayBufferView): void
  pause(): void
  resume(): void
  addEventListener(type: 'ping' | 'pong', listener: () => void): void
  removeEventListener(type: 'ping' | 'pong', listener: () => void): void
  onopen: (() => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: ((event: { code: number; reason: string; wasClean?: boolean }) => void) | null
  onerror: ((event: unknown) => void) | null
}

export interface TunnelDuplexLimits {
  /**
   * WS 发送队列高水位：超过后暂停向 socket 写入，Duplex 的 write 回调延后，
   * 背压经 h2 stream.write() === false 传播回 Hono 响应体读取端。
   */
  readonly highWaterMark: number
  /** 回落到该水位以下才恢复写入。 */
  readonly lowWaterMark: number
  /** 等待 WS 发送队列回落时的轮询间隔。 */
  readonly drainPollMs: number
}

export const DEFAULT_TUNNEL_LIMITS: TunnelDuplexLimits = {
  highWaterMark: 4 * 1024 * 1024,
  lowWaterMark: 1 * 1024 * 1024,
  drainPollMs: 5,
}

/**
 * 一条隧道连接的 WS <-> Duplex 桥接，双向都有界：
 *
 * - 入站（WS -> h2 server）：push 到 Duplex 的 readable buffer；一旦超过
 *   highWaterMark，push 返回 false，桥接暂停 WebSocket，等 h2 端读取后 resume。
 * - 出站（h2 server -> WS）：write 回调只在 socket.bufferedAmount 低于高水位后
 *   才触发；因此 h2 stream.write() 会在本地缓冲耗尽时返回 false，读取响应体的
 *   循环随之停下，端到端内存有界（可用 256MiB 流式验证）。
 *
 * 关闭后的写按「已丢弃」完成：隧道关闭后数据不可能送达，且 h2 close() 会同步
 * 冲刷挂起写，同步回调 error 会从 write() 抛出成为 uncaughtException，可能在
 * Daemon drain 写完会话事实之前杀掉进程。socket.send 抛错、destroy(error) 等
 * 真实失败仍原样回调 error。
 */
export class TunnelDuplex {
  readonly stream: Duplex
  private readonly limits: TunnelDuplexLimits
  private pendingWrite: {
    chunk: Buffer
    callback: (error?: Error | null) => void
  } | null = null
  private drainTimer: ReturnType<typeof setTimeout> | null = null
  private paused = false
  private closed = false

  constructor(
    private readonly socket: TunnelSocket,
    limits: Partial<TunnelDuplexLimits> = {},
  ) {
    this.limits = { ...DEFAULT_TUNNEL_LIMITS, ...limits }
    this.stream = new Duplex({
      readableHighWaterMark: 1024 * 1024,
      writableHighWaterMark: 64 * 1024,
      read: () => this.resumeSocket(),
      write: (chunk, _encoding, callback) => this.queueWrite(Buffer.from(chunk), callback),
      final: (callback) => {
        this.closeSocket()
        callback()
      },
      destroy: (error, callback) => {
        this.teardown(error instanceof Error ? error : null)
        callback(error)
      },
    })
  }

  /** WS message 到达时调用。 */
  receive(data: Uint8Array): void {
    if (this.closed) return
    if (!this.stream.push(data)) this.pauseSocket()
  }

  /** WS close 时调用：给 h2 server 一个干净的读端 EOF。 */
  endFromSocket(): void {
    if (this.closed) return
    this.closed = true
    this.clearDrainTimer()
    this.discardPendingWrite()
    this.stream.push(null)
  }

  /** WS error 时调用。 */
  errorFromSocket(error: Error): void {
    if (this.closed) return
    this.closed = true
    this.stream.destroy(error)
  }

  private queueWrite(chunk: Buffer, callback: (error?: Error | null) => void): void {
    if (this.closed) {
      callback()
      return
    }
    // Node 的 Writable 保证同一时刻只有一个 _write 在途。
    this.pendingWrite = { chunk, callback }
    this.pumpWrite()
  }

  private pumpWrite(): void {
    const pending = this.pendingWrite
    if (!pending) return
    if (this.closed) {
      this.pendingWrite = null
      pending.callback()
      return
    }
    if (this.socket.bufferedAmount > this.limits.highWaterMark) {
      this.scheduleDrainPoll()
      return
    }
    this.pendingWrite = null
    try {
      this.socket.send(pending.chunk)
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error))
      pending.callback(failure)
      this.stream.destroy(failure)
      return
    }
    pending.callback()
  }

  private scheduleDrainPoll(): void {
    if (this.drainTimer || this.closed) return
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null
      if (!this.closed && this.socket.bufferedAmount <= this.limits.lowWaterMark) {
        this.pumpWrite()
        return
      }
      if (!this.closed) this.scheduleDrainPoll()
    }, this.limits.drainPollMs)
    this.drainTimer.unref?.()
  }

  private pauseSocket(): void {
    if (this.paused || this.closed) return
    this.paused = true
    try {
      this.socket.pause()
    } catch {
      /* socket already gone; close/error will tear down */
    }
  }

  private resumeSocket(): void {
    if (!this.paused || this.closed) return
    this.paused = false
    try {
      this.socket.resume()
    } catch {
      /* socket already gone; close/error will tear down */
    }
  }

  private closeSocket(): void {
    if (this.closed) return
    this.closed = true
    this.clearDrainTimer()
    this.discardPendingWrite()
    try {
      this.socket.close()
    } catch {
      /* best-effort */
    }
  }

  private teardown(error: Error | null): void {
    this.closed = true
    this.clearDrainTimer()
    const pending = this.pendingWrite
    this.pendingWrite = null
    pending?.callback(error ?? undefined)
    try {
      this.socket.close()
    } catch {
      /* best-effort */
    }
  }

  /** 关闭转换时结算当前 pending write：数据已不可能送达，按丢弃完成。 */
  private discardPendingWrite(): void {
    const pending = this.pendingWrite
    this.pendingWrite = null
    pending?.callback()
  }

  private clearDrainTimer(): void {
    if (!this.drainTimer) return
    clearTimeout(this.drainTimer)
    this.drainTimer = null
  }
}
