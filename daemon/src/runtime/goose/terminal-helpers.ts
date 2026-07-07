/**
 * TerminalManager 工具函数
 *
 * 参考 acpx TerminalManager (MIT License) 的实现模式：
 * - UTF-8 安全截断
 * - env 合并
 * - spawn 等待
 */

import type { ChildProcess } from 'node:child_process'

import type { CreateTerminalRequest } from '@agentclientprotocol/sdk'

// ─── 常量 ────────────────────────────────────────────────────────────────

export const DEFAULT_OUTPUT_BYTE_LIMIT = 64 * 1024
export const KILL_GRACE_MS = 1_500

// ─── 工具函数 ────────────────────────────────────────────────────────────

/**
 * 按 UTF-8 字符边界从头部截断 buffer，确保不切断多字节字符。
 * 参考 acpx trimToUtf8Boundary()。
 */
export function trimToUtf8Boundary(buffer: Buffer, limit: number): Buffer {
  if (limit <= 0) return Buffer.alloc(0)
  if (buffer.length <= limit) return buffer

  let start = buffer.length - limit
  // 跳过 continuation bytes (0b10xxxxxx)
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) {
    start += 1
  }
  // 如果全部都是 continuation bytes（极端情况），回退到精确截断
  if (start >= buffer.length) {
    start = buffer.length - limit
  }
  return buffer.subarray(start)
}

export function toEnvObject(env: CreateTerminalRequest['env']): Record<string, string> {
  if (!env || env.length === 0) return { ...process.env } as Record<string, string>

  const merged: Record<string, string> = { ...process.env } as Record<string, string>
  for (const entry of env) {
    merged[entry.name] = entry.value
  }
  return merged
}

export function toCommandLine(command: string, args: string[] | undefined): string {
  if (!args || args.length === 0) return command
  return `${command} ${args.join(' ')}`
}

export function isNotFoundError(err: unknown): boolean {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT'
}

/** 等待 spawn 成功或 reject spawn error。参考 acpx。 */
export function waitForSpawn(proc: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    const onSpawn = (): void => {
      proc.off('error', onError)
      resolve()
    }
    const onError = (err: Error): void => {
      proc.off('spawn', onSpawn)
      reject(err)
    }
    proc.once('spawn', onSpawn)
    proc.once('error', onError)
  })
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
