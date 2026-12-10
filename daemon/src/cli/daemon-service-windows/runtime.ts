//! 默认执行器、临时文件、错误描述与日志跟随。
//!
//! 来源：拆分前的 `daemon-service-windows.ts` 第 506–637 行，逐行搬移，未改行为。

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { operationFailed } from '../runtime'

import type { WindowsCommandRunner } from './types'

export function defaultCommandRunner(): WindowsCommandRunner {
  return (argv) =>
    new Promise((resolve, reject) => {
      const [command, ...args] = argv
      const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      const stdout: Buffer[] = []
      const stderr: Buffer[] = []
      child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk))
      child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk))
      child.once('error', reject)
      child.once('close', (exitCode) =>
        resolve({
          exitCode,
          stdout: Buffer.concat(stdout),
          stderr: Buffer.concat(stderr).toString('utf8'),
        }),
      )
    })
}

/** 把 Task XML 写成 UTF-16LE（带 BOM）临时文件，schtasks /Create /XML 依赖此编码。 */
/**
 * 删除临时文件：Windows 上守护子进程可能继承句柄导致删除失败，
 * 此时把路径写到 stderr（可观测），不静默吞掉。
 */
export async function removeTempFile(path: string): Promise<void> {
  try {
    await rm(path, { force: true })
  } catch (error) {
    process.stderr.write(
      `[daemon] 临时任务定义未能删除，可手动清理：${path}（${error instanceof Error ? error.message : String(error)}）\n`,
    )
  }
}

export function describeOperationError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function writeTaskXmlFileDefault(xml: string): Promise<string> {
  const path = join(tmpdir(), `beecodeai-task-${randomUUID()}.xml`)
  await writeFile(path, Buffer.from(`\uFEFF${xml}`, 'utf16le'))
  return path
}

export function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

/**
 * daemon logs -f 的本地 tail：先输出现有末尾 N 行，再轮询文件增量写到 stdout。
 * 不调用 PowerShell；进程按 Ctrl-C 退出。
 */
export function defaultFollowLogFile(): (path: string, lineCount: number) => Promise<void> {
  return async (path, lineCount) => {
    let position = 0
    let printedTail = false
    for (;;) {
      let size: number | null = null
      try {
        const info = await stat(path)
        size = info.size
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      if (size === null) {
        await delay(250)
        continue
      }
      if (!printedTail) {
        const text = await readFile(path, 'utf8')
        const linesList = text.split(/\r?\n/)
        if (linesList.at(-1) === '') linesList.pop()
        const tail = linesList.slice(-lineCount)
        if (tail.length > 0) process.stdout.write(`${tail.join('\n')}\n`)
        position = size
        printedTail = true
      } else {
        if (size < position) position = 0
        if (size > position) {
          const handle = await open(path, 'r')
          try {
            const length = size - position
            const buffer = Buffer.alloc(length)
            await handle.read(buffer, 0, length, position)
            position = size
            process.stdout.write(buffer)
          } finally {
            await handle.close()
          }
        }
      }
      await delay(250)
    }
  }
}

/**
 * 解析 Windows 桌面端二进制：显式 --desktop-executable → BEECODEAI_DESKTOP_BINARY →
 * Velopack current（%LOCALAPPDATA%\BeeCodeAI-Desktop-<代号>\current\beecodeai-desktop.exe）
 * → 旧同目录 beecodeai-desktop.exe；都取不到明确失败，不注册坏任务（父提案 §5.5）。
 */
export function resolveWindowsDesktopExecutable(input: {
  explicit?: string
  envValue?: string
  deployment: string
  installRoot: string
  localAppData?: string
  exists?: (path: string) => boolean
}): string {
  const explicit = input.explicit?.trim()
  if (explicit) return resolve(explicit)
  const envValue = input.envValue?.trim()
  if (envValue) return resolve(envValue)
  const exists = input.exists ?? existsSync
  const localAppData = input.localAppData?.trim()
  const velopack = localAppData
    ? join(
        localAppData,
        `BeeCodeAI-Desktop-${input.deployment}`,
        'current',
        'beecodeai-desktop.exe',
      )
    : null
  if (velopack && exists(velopack)) return velopack
  const legacy = join(input.installRoot, 'beecodeai-desktop.exe')
  if (exists(legacy)) return legacy
  throw operationFailed(
    `无法解析 Windows 桌面端二进制：已尝试 --desktop-executable、BEECODEAI_DESKTOP_BINARY、${velopack ?? '<LOCALAPPDATA 未设置>'}、${legacy}；请显式传入 --desktop-executable`,
  )
}
