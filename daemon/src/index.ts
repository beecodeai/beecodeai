/**
 * beecodeai-daemon 入口 — 启动 HTTP + WebSocket 服务
 *
 * 环境变量：
 *   PORT — 监听端口（默认 9628）
 *   HOST — 绑定地址（默认 0.0.0.0）
 */

// 强制 stdout 行缓冲（当 piped 时默认 block-buffer，导致日志延迟）
import { writeSync } from 'node:fs'

if (!process.stdout.isTTY) {
  process.stdout.write = function (
    this: typeof process.stdout,
    chunk: string | Uint8Array,
    ...args: unknown[]
  ) {
    const cb = args.find((a) => typeof a === 'function') as ((...a: unknown[]) => void) | undefined
    const encoding = args.find((a) => typeof a === 'string') as string | undefined
    const str =
      typeof chunk === 'string'
        ? chunk
        : Buffer.from(chunk).toString((encoding || 'utf8') as BufferEncoding)
    // 按行刷新到 fd 1（stdout）
    writeSync(1, str)
    if (cb) cb()
    return true
  } as typeof process.stdout.write
}

// PATH 注入：确保 daemon 子进程（含 opencode server）能找到 opencode 二进制和 beecodeai CLI
import { BIN_DIR } from './services/exec-utils'

const OPENCODE_BIN_DIR = `${process.env.HOME}/.opencode/bin`
process.env.PATH = `${OPENCODE_BIN_DIR}:${BIN_DIR}:${process.env.PATH}`

import { AgentServer } from './server'

const port = parseInt(process.env.PORT ?? '9628', 10)
const host = process.env.HOST ?? '0.0.0.0'

const server = new AgentServer({ port, host })

async function main() {
  try {
    await server.start()
  } catch (err) {
    console.error('Failed to start server:', err)
    process.exit(1)
  }
}

// 优雅关闭
process.on('SIGINT', async () => {
  console.log('\nShutting down...')
  await server.stop()
  process.exit(0)
})

process.on('SIGTERM', async () => {
  console.log('\nShutting down...')
  await server.stop()
  process.exit(0)
})

// 全局异常处理 — 防止未捕获的异常导致进程静默崩溃
process.on('uncaughtException', (err) => {
  console.error('uncaughtException:', err)
  // 不立即退出，给日志刷新时间
  setImmediate(() => process.exit(1))
})

process.on('unhandledRejection', (reason) => {
  console.error('unhandledRejection:', reason)
})

main()
