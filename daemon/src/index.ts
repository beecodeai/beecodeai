/**
 * beecodeai-daemon 入口 — 启动 HTTP/SSE execution service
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

import { Daemon } from './daemon'
import { runDaemonProcess } from './daemon-process'
import { DEPLOY_ENV, DEPLOY_PORT, DEV_PORT, getEnv } from './env-config'

export function resolveListenerPort(): number {
  // 显式部署端口优先（安装器对非默认部署强制注入，见 getDeployment 与 install）
  const explicit = process.env.BEECODEAI_PORT
  if (explicit !== undefined && explicit !== '') {
    const parsed = Number(explicit)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      throw new Error(`[env-config] invalid BEECODEAI_PORT="${explicit}"`)
    }
    return parsed
  }
  if (getEnv() === DEPLOY_ENV) return DEPLOY_PORT
  return Number.parseInt(process.env.PORT ?? String(DEV_PORT), 10)
}

const port = resolveListenerPort()
const host = process.env.HOST ?? '0.0.0.0'

runDaemonProcess(new Daemon({ port, host }))
