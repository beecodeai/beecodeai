/**
 * Pi RPC 客户端：spawn `pi --mode rpc` 子进程并通过 stdin/stdout JSONL 通信。
 *
 * 协议（pi 0.84.x 实测）：
 * - 请求：stdin 每行一个 JSON `{id, type: "<command>", ...}`（id 由客户端分配）
 * - 响应：stdout `{id, type: "response", command, success, data?}`（与请求 id 对应）
 * - 事件：stdout 其他 `{type: "agent_start" | ... }` 行（与内嵌 AgentSession 事件同域）
 * - stdin 关闭 = 优雅退出；进程意外退出 = session 死亡
 *
 * 非常量说明：prompt 的 success 响应只代表 preflight 通过，turn 结果经事件流
 * （agent_settled / turn_end）交付，与内嵌模式生命周期一致。
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

/** stderr 只留尾部用于错误诊断，避免长会话内存膨胀。 */
const STDERR_RING_LIMIT = 16_000

export interface PiRpcClientOptions {
  executable: string
  args: string[]
  cwd: string
  env: Record<string, string>
  /** stdout 上除 response 外的所有 JSONL 行（含无法解析的原始行，绝不静默丢弃）。 */
  onEvent: (event: Record<string, unknown>) => void
  /** 进程退出（除 close() 主动触发外）时回调；携带退出信息。 */
  onExit: (info: { code: number | null; signal: string | null; stderrTail: string }) => void
  label?: string
}

export class PiRpcClient {
  private readonly proc: ChildProcess
  private readonly pending = new Map<
    number,
    { resolve: (data: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >()
  private nextId = 1
  private stderrTail = ''
  private closedByClient = false
  private exitHandled = false

  constructor(private readonly options: PiRpcClientOptions) {
    this.proc = spawn(options.executable, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const label = options.label ?? 'pi'
    this.proc.stdout?.setEncoding('utf8')
    this.proc.stderr?.setEncoding('utf8')
    const stdout = this.proc.stdout
    if (!stdout) throw new Error(`${label}: spawn produced no stdout pipe`)
    const lines = createInterface({ input: stdout })
    lines.on('line', (line) => this.handleLine(line))
    this.proc.stderr?.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_RING_LIMIT)
    })
    this.proc.on('error', (error) => {
      this.failAllPending(new Error(`${label}: process error: ${error.message}`))
    })
    this.proc.on('exit', (code, signal) => {
      if (this.exitHandled) return
      this.exitHandled = true
      this.failAllPending(
        new Error(
          `${label}: rpc process exited (code=${code} signal=${signal})${
            this.stderrTail.trim() ? ` stderr: ${this.stderrTail.trim().slice(-800)}` : ''
          }`,
        ),
      )
      options.onExit({ code, signal, stderrTail: this.stderrTail })
    })
  }

  get exited(): boolean {
    return this.exitHandled
  }

  /**
   * 发送命令并等待对应 response。success=false 或超时都会 reject。
   * 注意：prompt 的 resolve 只代表 preflight 通过，不代表 turn 结束。
   */
  async request(command: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> {
    if (this.closedByClient) throw new Error('pi rpc client is closed')
    const id = this.nextId++
    const line = JSON.stringify({ id, ...command })
    const result = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(
          new Error(
            `pi rpc request ${String(command.type)} timed out after ${timeoutMs}ms${
              this.stderrTail.trim() ? ` stderr: ${this.stderrTail.trim().slice(-800)}` : ''
            }`,
          ),
        )
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
    })
    this.proc.stdin?.write(`${line}\n`)
    return result
  }

  /** 优雅关闭：stdin 结束 → 等待退出；超时 SIGTERM → SIGKILL。幂等。 */
  async close(graceMs = 3_000): Promise<void> {
    if (this.exitHandled) return
    this.closedByClient = true
    const proc = this.proc
    const exited = new Promise<void>((resolve) => {
      if (proc.exitCode !== null || proc.signalCode != null) resolve()
      else proc.once('exit', () => resolve())
    })
    proc.stdin?.end()
    await Promise.race([exited, delay(graceMs)])
    if (proc.exitCode !== null || proc.signalCode != null) return
    proc.kill('SIGTERM')
    await Promise.race([exited, delay(graceMs)])
    if (proc.exitCode !== null || proc.signalCode != null) return
    proc.kill('SIGKILL')
    await exited
  }

  private handleLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed) return
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      // 非 JSON 输出保留为可观测诊断事件，不静默丢弃。
      this.options.onEvent({ type: 'rpc_unparsed_output', line: trimmed })
      return
    }
    if (parsed === null || typeof parsed !== 'object') {
      this.options.onEvent({ type: 'rpc_unparsed_output', line: trimmed })
      return
    }
    const record = parsed as Record<string, unknown>
    if (record.type === 'response') {
      const id = typeof record.id === 'number' ? record.id : undefined
      const waiter = id !== undefined ? this.pending.get(id) : undefined
      if (!waiter) {
        this.options.onEvent({ type: 'rpc_unmatched_response', response: record })
        return
      }
      clearTimeout(waiter.timer)
      this.pending.delete(id!)
      if (record.success === true) waiter.resolve(record.data)
      else
        waiter.reject(
          new Error(
            `pi rpc command ${String(record.command)} failed: ${String(
              record.error ?? 'unknown error',
            )}`,
          ),
        )
      return
    }
    this.options.onEvent(record)
  }

  private failAllPending(error: Error): void {
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
    this.pending.clear()
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
