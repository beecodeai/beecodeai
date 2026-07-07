/**
 * TerminalManager 真实进程清理测试
 *
 * 使用真实 spawn 验证 process group 清理。
 */

import { afterEach, describe, expect, it } from 'vitest'
import { TerminalManager } from '../../../src/runtime/goose/terminal-manager'

// ─── 工具 ──────────────────────────────────────────────────────────────────

/** 等待条件成立，轮询间隔 50ms，默认超时 1000ms */
async function waitFor(fn: () => boolean, timeoutMs = 1000, intervalMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!fn()) {
    if (Date.now() > deadline) {
      throw new Error(`waitFor: condition not met within ${timeoutMs}ms`)
    }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

function countSleep(): number {
  const { execSync } = require('node:child_process')
  const out = execSync('ps -eo comm | grep "^sleep$" | wc -l || true', {
    encoding: 'utf8',
  }).trim()
  return parseInt(out, 10) || 0
}

/** 杀掉所有 sleep 进程，用于测试间清理 */
function killAllSleep(): void {
  try {
    const { execSync } = require('node:child_process')
    execSync('pkill -9 "^sleep$" 2>/dev/null || true', { encoding: 'utf8' })
  } catch {
    // best-effort
  }
}

afterEach(() => {
  killAllSleep()
})

// ─── 测试 ──────────────────────────────────────────────────────────────────

describe('process group cleanup（真实进程）', () => {
  it('releaseTerminal 清理整个 process group', async () => {
    const baseline = countSleep()
    const manager = new TerminalManager()

    const { terminalId } = await manager.createTerminal({
      sessionId: 's1',
      command: 'sleep',
      args: ['120'],
    })

    await waitFor(() => countSleep() > baseline)
    expect(countSleep()).toBeGreaterThan(baseline)

    await manager.releaseTerminal({ terminalId, sessionId: 's1' })

    await waitFor(() => countSleep() <= baseline)
    expect(countSleep()).toBeLessThanOrEqual(baseline)
  }, 15000)

  it('killTerminal 清理整个 process group', async () => {
    const baseline = countSleep()
    const manager = new TerminalManager()

    const { terminalId } = await manager.createTerminal({
      sessionId: 's1',
      command: 'sleep',
      args: ['120'],
    })

    await waitFor(() => countSleep() > baseline)
    expect(countSleep()).toBeGreaterThan(baseline)

    await manager.killTerminal({ terminalId, sessionId: 's1' })

    await new Promise((r) => setTimeout(r, 200))
    const out = await manager.terminalOutput({ terminalId, sessionId: 's1' })
    expect(out.exitStatus).toBeDefined()

    await waitFor(() => countSleep() <= baseline)
    expect(countSleep()).toBeLessThanOrEqual(baseline)
  }, 15000)

  it('killTerminal 对忽略 SIGTERM 的进程仍能终止（grace → SIGKILL）', async () => {
    const { execSync } = await import('node:child_process')
    const marker = `test-ignterm-${process.pid}-${Date.now()}`
    const manager = new TerminalManager()

    const { terminalId } = await manager.createTerminal({
      sessionId: 's1',
      command: 'node',
      args: [
        '-e',
        `process.title='${marker}';process.on('SIGTERM',()=>{});setTimeout(()=>{},120000)`,
      ],
    })

    await new Promise((r) => setTimeout(r, 500))
    expect(execSync(`pgrep -f "${marker}" || true`, { encoding: 'utf8' }).trim()).toBeTruthy()

    await manager.killTerminal({ terminalId, sessionId: 's1' })

    await new Promise((r) => setTimeout(r, 200))
    const out = await manager.terminalOutput({ terminalId, sessionId: 's1' })
    expect(out.exitStatus).toBeDefined()

    await new Promise((r) => setTimeout(r, 3000))
    const pgrepAfter = execSync(`ps -eo comm | grep "^${marker}$" || true`, {
      encoding: 'utf8',
    }).trim()
    expect(pgrepAfter).toBe('')
  }, 20000)
})
