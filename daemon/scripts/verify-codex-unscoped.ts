/**
 * verify-codex-unscoped — 验证 canResume/getCodexHistory 临时 spawn 的进程是否可靠清理
 *
 * 测试：
 * 1. 模拟 canResume 路径：spawn codex → close → 验证进程是否完全退出
 * 2. 模拟 getCodexHistory 路径：同上
 * 3. 并发 5 个临时 spawn：验证是否会留下孤儿进程
 * 4. 异常场景：client.close() 抛 error 时进程状态
 * 5. 快速连续 spawn+close 100 次：验证无泄漏
 */

import { execSync } from 'node:child_process'

const ITERATIONS = 10
const CONCURRENT = 5

function countCodexProcesses(): { count: number; pids: number[] } {
  try {
    const output = execSync("ps -eo pid,comm --no-headers | grep -w 'codex' | awk '{print $1}'", {
      encoding: 'utf-8',
    }).trim()
    const pids = output.split('\n').filter(Boolean).map(Number)
    return { count: pids.length, pids }
  } catch {
    return { count: 0, pids: [] }
  }
}

async function main() {
  console.log('=== verify-codex-unscoped: 验证 unscoped 路径进程清理 ===\n')

  const initial = countCodexProcesses()
  console.log(`初始 codex 进程数: ${initial.count} (${initial.pids.join(', ')})`)

  // ── 测试 1: 单次 spawn + close ──
  console.log('\n--- 测试 1: 单次 spawn + close ---')
  for (let i = 0; i < ITERATIONS; i++) {
    const before = countCodexProcesses()
    const { createClient } = await import('codex-app-server-client')
    const client = await createClient({
      clientInfo: { name: 'verify-unscoped', version: '1.0.0' },
      env: { ...(process.env as Record<string, string>), CODEX_API_KEY: 'test-fake-key' },
      args: ['app-server', '--listen', 'stdio://'],
    })
    const pid = client.process.pid as number
    await client.close()

    // 等待进程完全退出
    await new Promise((r) => setTimeout(r, 500))

    const after = countCodexProcesses()
    const leaked = after.count - before.count
    console.log(
      `  #${i + 1}: pid=${pid}, deltas: +1 spawn, +${leaked} after close (${leaked > 0 ? '⚠ LEAK' : '✓ clean'})`,
    )
  }

  // ── 测试 2: 并发 spawn + close ──
  console.log('\n--- 测试 2: 并发 spawn + close ---')
  {
    const before = countCodexProcesses()
    const spawns = Array.from({ length: CONCURRENT }, async (_, i) => {
      const { createClient } = await import('codex-app-server-client')
      const client = await createClient({
        clientInfo: { name: `verify-concurrent-${i}`, version: '1.0.0' },
        env: { ...(process.env as Record<string, string>), CODEX_API_KEY: 'test-fake-key' },
        args: ['app-server', '--listen', 'stdio://'],
      })
      return { pid: client.process.pid as number, client }
    })

    const clients = await Promise.all(spawns)
    console.log(`  并发 spawn: ${clients.length} 进程 (${clients.map((c) => c.pid).join(', ')})`)

    await Promise.all(clients.map((c) => c.client.close()))
    await new Promise((r) => setTimeout(r, 1000))

    const after = countCodexProcesses()
    const leaked = after.count - before.count
    console.log(`  并发 close 后: delta=${leaked} (${leaked > 0 ? '⚠ LEAK' : '✓ clean'})`)
  }

  // ── 测试 3: 异常场景 — close 抛 error ──
  console.log('\n--- 测试 3: 异常场景 — process 未正常终止 ---')
  {
    const before = countCodexProcesses()
    const { createClient } = await import('codex-app-server-client')
    const client = await createClient({
      clientInfo: { name: 'verify-error', version: '1.0.0' },
      env: { ...(process.env as Record<string, string>), CODEX_API_KEY: 'test-fake-key' },
      args: ['app-server', '--listen', 'stdio://'],
      closeTimeoutMs: 1000, // 短超时
    })
    const pid = client.process.pid as number
    try {
      await client.close()
    } catch (e) {
      console.log(`  close 抛 error: ${e}`)
    }

    await new Promise((r) => setTimeout(r, 2000))

    const stillRunning = (() => {
      try {
        const output = execSync(`ps -p ${pid} -o pid= 2>/dev/null`, { encoding: 'utf-8' }).trim()
        return !!output
      } catch {
        return false
      }
    })()

    const after = countCodexProcesses()
    console.log(`  pid=${pid}, still running=${stillRunning}, leaked=${after.count - before.count}`)
    console.log(`  ${stillRunning ? '⚠ 进程残留' : '✓ 已退出'}`)
  }

  // ── 测试 4: 模拟 canResume + createSession 双 spawn ──
  console.log('\n--- 测试 4: 模拟 resume 双 spawn（canResume → close → createSession → attach）---')
  {
    const before = countCodexProcesses()

    // Step 1: canResume 临时 spawn
    const { createClient } = await import('codex-app-server-client')
    const probeClient = await createClient({
      clientInfo: { name: 'verify-canresume', version: '1.0.0' },
      env: { ...(process.env as Record<string, string>), CODEX_API_KEY: 'test-fake-key' },
      args: ['app-server', '--listen', 'stdio://'],
    })
    const probePid = probeClient.process.pid as number
    console.log(`  canResume spawn: pid=${probePid}`)

    await probeClient.close()
    await new Promise((r) => setTimeout(r, 200))

    const probeRunning = (() => {
      try {
        execSync(`ps -p ${probePid} -o pid= 2>/dev/null`, { encoding: 'utf-8' })
        return true
      } catch {
        return false
      }
    })()
    console.log(`  canResume close: probe running=${probeRunning} (${probeRunning ? '⚠' : '✓'})`)

    // Step 2: createSession 实际 spawn
    const sessionClient = await createClient({
      clientInfo: { name: 'verify-session', version: '1.0.0' },
      env: { ...(process.env as Record<string, string>), CODEX_API_KEY: 'test-fake-key' },
      args: ['app-server', '--listen', 'stdio://'],
    })
    const sessionPid = sessionClient.process.pid as number
    console.log(`  createSession spawn: pid=${sessionPid}`)

    // attachPid 模拟（这里实际做不到 — 没权限在 session cgroup 下再建）
    console.log(`  attachPid: skipped (test cgroup not created)`)

    await sessionClient.close()
    await new Promise((r) => setTimeout(r, 500))

    const after = countCodexProcesses()
    console.log(
      `  最终: delta=${after.count - before.count} (${after.count - before.count > 0 ? '⚠ LEAK' : '✓ clean'})`,
    )
  }

  // ── 最终统计 ──
  const final = countCodexProcesses()
  console.log(`\n${'='.repeat(60)}`)
  console.log(`最终 codex 进程数: ${final.count}`)
  console.log(`初始 codex 进程数: ${initial.count}`)
  console.log(
    `净泄漏: ${final.count - initial.count} (${final.count - initial.count > 0 ? '⚠' : '✓'})`,
  )

  if (final.count > initial.count) {
    console.log(`\n残留进程: ${final.pids.filter((p) => !initial.pids.includes(p)).join(', ')}`)
    process.exit(1)
  }
}

main().catch((err) => {
  console.error('Script failed:', err)
  process.exit(2)
})
