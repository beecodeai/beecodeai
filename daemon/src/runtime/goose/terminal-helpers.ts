/**
 * TerminalManager 工具函数
 *
 * 参考 acpx TerminalManager (MIT License) 的实现模式：
 * - UTF-8 安全截断
 * - env 合并
 * - spawn 等待
 */

import type { ChildProcess } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join, resolve } from 'node:path'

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

// 需要排除的环境变量（避免外层 agent 身份串扰到 goose terminal 子进程）
const EXCLUDED_ENV_KEYS = new Set(['BEECODEAI_AGENT_ID', 'BEECODEAI_TASK_ID'])

export function toEnvObject(env: CreateTerminalRequest['env']): Record<string, string> {
  // 排除外层 agent 的身份环境变量
  const baseEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !EXCLUDED_ENV_KEYS.has(key)) {
      baseEnv[key] = value
    }
  }

  if (!env || env.length === 0) return baseEnv

  const merged: Record<string, string> = { ...baseEnv }
  for (const entry of env) {
    merged[entry.name] = entry.value
  }
  return merged
}

/**
 * 在启动闸门释放前解析结构化 argv 的可执行文件。
 *
 * bootstrap shell 无法将 exec 的 ENOENT 回传为 createTerminal 错误；先解析可保留
 * Node spawn 的“不可执行命令在创建 terminal 时失败”契约，且不会执行用户命令。
 */
export function resolveExecutable(
  command: string,
  cwd: string,
  pathEnv: string | undefined,
): string {
  if (command.includes('/')) {
    const candidate = isAbsolute(command) ? command : resolve(cwd, command)
    if (!statSync(candidate).isFile()) throw createAccessError(command)
    accessSync(candidate, constants.X_OK)
    return candidate
  }

  let permissionError: NodeJS.ErrnoException | undefined
  for (const entry of (pathEnv ?? process.env.PATH ?? '').split(delimiter)) {
    const candidate = join(entry || cwd, command)
    try {
      if (!statSync(candidate).isFile()) {
        permissionError ??= createAccessError(command)
        continue
      }
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        permissionError ??= err as NodeJS.ErrnoException
      }
    }
  }

  if (permissionError) throw permissionError
  throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: 'ENOENT' })
}

function createAccessError(command: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`spawn ${command} EACCES`), { code: 'EACCES' })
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
