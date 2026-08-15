import { spawn } from 'node:child_process'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'

const exits = new WeakMap()

export function startOwnedProcess(command, args, options = {}) {
  const child = spawn(command, args, { ...options, detached: process.platform !== 'win32' })
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  exits.set(child, exit)
  child.processGroup = process.platform !== 'win32'
  return child
}

export function waitForProcessExit(child) {
  if (child.exitCode !== null || child.signalCode !== null)
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode })
  const exit = exits.get(child)
  if (!exit) throw new Error('Process was not started with startOwnedProcess')
  return exit
}

function signalProcessGroup(child, signal) {
  if (!child.pid) return
  try {
    if (process.platform === 'win32') {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal)
    } else process.kill(-child.pid, signal)
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}

async function waitForProcessGroupExit(child, timeoutMs) {
  if (process.platform === 'win32' || !child.pid) return
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(-child.pid, 0)
    } catch (error) {
      if (error.code === 'ESRCH') return
      throw error
    }
    await sleep(20)
  }
  throw new Error(`Process group ${child.pid} did not exit within ${timeoutMs}ms`)
}

async function withTimeout(promise, timeoutMs) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Process stop timeout')), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export async function stopOwnedProcess(child, timeoutMs = 5_000) {
  signalProcessGroup(child, 'SIGTERM')
  const exit = waitForProcessExit(child)
  try {
    await withTimeout(Promise.all([exit, waitForProcessGroupExit(child, timeoutMs)]), timeoutMs)
  } catch {
    signalProcessGroup(child, 'SIGKILL')
    await withTimeout(Promise.all([exit, waitForProcessGroupExit(child, timeoutMs)]), timeoutMs)
  }
}

export async function stopOwnedProcesses(children, timeoutMs = 5_000) {
  await Promise.all(children.map((child) => stopOwnedProcess(child, timeoutMs)))
}
