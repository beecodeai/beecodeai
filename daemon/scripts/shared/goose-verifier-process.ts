import { strict as assert } from 'node:assert'
import { existsSync, readFileSync } from 'node:fs'
import type { Server } from 'node:http'

export interface ProcessSnapshot {
  pid: number
  cgroup: string
  command: string
}

export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

export function readCgroup(pid: number): string {
  const line = readFileSync(`/proc/${pid}/cgroup`, 'utf8')
    .split('\n')
    .find((value) => value.startsWith('0::'))
  return line?.slice(3).trim() ?? ''
}

export function readCommand(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim()
  } catch {
    return '<unknown>'
  }
}

export function readParentPid(pid: number): number {
  const status = readFileSync(`/proc/${pid}/status`, 'utf8')
  const ppidLine = status.split('\n').find((line) => line.startsWith('PPid:'))
  assert(ppidLine, `Cannot read PPid for PID ${pid}`)
  return Number(ppidLine.split('\t')[1])
}

export function readProcessGroup(pid: number): number {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  const afterCommand = stat.slice(stat.lastIndexOf(')') + 2)
  return Number(afterCommand.split(' ')[2])
}

export function snapshotProcesses(pids: number[]): ProcessSnapshot[] {
  return pids.map((pid) => ({ pid, cgroup: readCgroup(pid), command: readCommand(pid) }))
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  label: string,
  intervalMs = 200,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`)
}

export async function waitForFileContent(path: string, timeoutMs: number): Promise<string> {
  let content = ''
  await waitFor(
    () => {
      if (!existsSync(path)) return false
      content = readFileSync(path, 'utf8').trim()
      return content.length > 0
    },
    timeoutMs,
    path,
    100,
  )
  return content
}

export async function waitForProcessGone(pid: number, timeoutMs: number): Promise<boolean> {
  try {
    await waitFor(() => !processExists(pid), timeoutMs, `PID ${pid} to exit`, 50)
    return true
  } catch {
    return false
  }
}

export async function portIsClosed(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/api/worker/input`, { method: 'POST' })
    return false
  } catch {
    return true
  }
}

export async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()))
  })
}
