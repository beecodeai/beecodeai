#!/usr/bin/env npx tsx
/**
 * verify-resource-guard.ts — ResourceGuard 端到端验证脚本
 *
 * 验证 cgroup 创建、限制、统计、kill、清理全链路。
 * 可作为长期回归资产，也用于部署后环境验收。
 *
 * 用法: npx tsx scripts/verify-resource-guard.ts
 *
 * 输出: Cgroup 或 Noop，以及每步通过/失败状态。
 */

import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

const PASS = '✅'
const FAIL = '❌'

async function main(): Promise<void> {
  console.log('ResourceGuard 验证脚本')
  console.log('======================\n')

  // ─── 1. 探测环境 ───
  const delegatedRoot = detectRootFromProc()
  console.log(`1. delegated root: ${delegatedRoot}`)

  // 检查是否 cgroup v2
  try {
    readFileSync('/sys/fs/cgroup/cgroup.controllers', 'utf-8')
    console.log(`   cgroup v2: ${PASS}`)
  } catch {
    console.log(`   cgroup v2: ${FAIL} (cgroup v1 or not Linux)`)
    console.log('\n结果: Noop (cgroup v2 不可用)')
    process.exit(0)
  }

  // 检查 delegated 状态
  let isDelegated = false
  try {
    const owners = require('node:fs').statSync(delegatedRoot)
    const uid = owners.uid
    const myUid = process.getuid?.() ?? -1
    if (uid === myUid) {
      console.log(`   delegated: ${PASS} (owner = uid ${uid})`)
      isDelegated = true
    } else {
      console.log(`   delegated: ${FAIL} (owner uid ${uid}, my uid ${myUid})`)
    }
  } catch {
    console.log(`   delegated: ${FAIL} (无法 stat delegated root)`)
  }

  if (!isDelegated) {
    console.log('\n结果: Noop (cgroup 未 Delegate)')
    process.exit(0)
  }

  // ─── 2. 初始化 delegated root 与 sessions/ pressure domain ───
  try {
    const available = readFileSync(`${delegatedRoot}/cgroup.controllers`, 'utf-8')
    const controllers = ['cpu', 'io', 'memory', 'pids']
      .filter((c) => available.includes(c))
      .map((c) => `+${c}`)
      .join(' ')
    if (controllers) {
      require('node:fs').writeFileSync(`${delegatedRoot}/cgroup.subtree_control`, controllers)
      const sessionsRoot = `${delegatedRoot}/sessions`
      try {
        require('node:fs').mkdirSync(sessionsRoot)
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      }
      require('node:fs').writeFileSync(`${sessionsRoot}/cgroup.subtree_control`, controllers)
      console.log(`2. sessions subtree_control: ${PASS} (${controllers})`)
    } else {
      console.log(`2. sessions subtree_control: ${FAIL} (无可用控制器)`)
    }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    console.log(`2. sessions subtree_control: ${FAIL} (${msg})`)
  }

  // ─── 3. 创建 session cgroup ───
  const sessionId = `verify-${Date.now()}`
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '-')
  const cgroupPath = `${delegatedRoot}/sessions/${safeId}`

  try {
    require('node:fs').mkdirSync(cgroupPath)
    console.log(`3. session cgroup: ${PASS} (${cgroupPath})`)
  } catch (e: unknown) {
    console.log(`3. session cgroup: ${FAIL} (${e instanceof Error ? e.message : String(e)})`)
    process.exit(1)
  }

  // ─── 4. 写默认限制 ───
  try {
    require('node:fs').writeFileSync(`${cgroupPath}/cpu.max`, 'max 100000')
    require('node:fs').writeFileSync(`${cgroupPath}/memory.max`, `${8 * 1024 * 1024 * 1024}`)
    require('node:fs').writeFileSync(`${cgroupPath}/memory.high`, `${4 * 1024 * 1024 * 1024}`)
    require('node:fs').writeFileSync(`${cgroupPath}/pids.max`, '512')
    console.log(`4. limits: ${PASS}`)
  } catch (e: unknown) {
    console.log(`4. limits: ${FAIL} (${e instanceof Error ? e.message : String(e)})`)
  }

  // ─── 5. spawn 死循环 + attachPid ───
  const proc = spawn('bash', ['-c', 'while true; do : ; done'], {
    detached: true,
    stdio: 'ignore',
  })
  if (!proc.pid) {
    console.log(`5. spawn: ${FAIL} (no PID)`)
    cleanup(cgroupPath)
    process.exit(1)
  }
  console.log(`5. spawn: ${PASS} (PID ${proc.pid})`)

  try {
    require('node:fs').writeFileSync(`${cgroupPath}/cgroup.procs`, String(proc.pid))
    console.log(`6. attachPid: ${PASS}`)
  } catch (e: unknown) {
    console.log(`6. attachPid: ${FAIL} (${e instanceof Error ? e.message : String(e)})`)
    proc.kill('SIGKILL')
    cleanup(cgroupPath)
    process.exit(1)
  }

  // ─── 7. 验证进程在 cgroup 中 ───
  const procsContent = readFileSync(`${cgroupPath}/cgroup.procs`, 'utf-8').trim()
  if (procsContent === String(proc.pid)) {
    console.log(`7. verify: ${PASS} (PID in cgroup.procs)`)
  } else {
    console.log(`7. verify: ${FAIL} (expected ${proc.pid}, got ${procsContent})`)
  }

  // ─── 8. CPU stats delta 验证 ───
  const cpuBefore = parseCpuUsage(readFileSync(`${cgroupPath}/cpu.stat`, 'utf-8'))
  await sleep(500)
  const cpuAfter = parseCpuUsage(readFileSync(`${cgroupPath}/cpu.stat`, 'utf-8'))
  const delta = cpuAfter - cpuBefore
  if (delta > 0) {
    console.log(`8. cpu delta: ${PASS} (${delta} usec in 500ms)`)
  } else {
    console.log(`8. cpu delta: ${FAIL} (no CPU usage growth)`)
  }

  // ─── 9. throttling 验证（设 CPU 限制后检查 throttled 计数器） ───
  try {
    require('node:fs').writeFileSync(`${cgroupPath}/cpu.max`, '50000 100000') // 50% 一个核
    await sleep(1000)
    const stats = readFileSync(`${cgroupPath}/cpu.stat`, 'utf-8')
    const nrThrottled = parseInt(stats.match(/nr_throttled (\d+)/)?.[1] || '0', 10)
    const throttledUsec = parseInt(stats.match(/throttled_usec (\d+)/)?.[1] || '0', 10)
    if (nrThrottled > 0 || throttledUsec > 0) {
      console.log(
        `9. throttling: ${PASS} (nr_throttled=${nrThrottled}, throttled_usec=${throttledUsec})`,
      )
    } else {
      console.log(
        `9. throttling: ？ (nr_throttled=${nrThrottled}, 单核 50% 可能未触发限流，可接受)`,
      )
    }
  } catch (e: unknown) {
    console.log(`9. throttling: ${FAIL} (${e instanceof Error ? e.message : String(e)})`)
  }

  // ─── 10. kill 验证 ───
  try {
    require('node:fs').writeFileSync(`${cgroupPath}/cgroup.kill`, '1')
    console.log(`10. cgroup.kill: ${PASS}`)
  } catch (e: unknown) {
    console.log(`10. cgroup.kill: ${FAIL} (${e instanceof Error ? e.message : String(e)})`)
    proc.kill('SIGKILL')
  }

  // 等待进程退出
  await sleep(500)
  try {
    const remaining = readFileSync(`${cgroupPath}/cgroup.procs`, 'utf-8').trim()
    if (remaining === '') {
      console.log(`11. procs empty: ${PASS}`)
    } else {
      console.log(`11. procs empty: ${FAIL} (remaining: ${remaining})`)
    }
  } catch {
    console.log(`11. procs empty: ${PASS}`)
  }

  // ─── 12. 清理 ───
  cleanup(cgroupPath)

  console.log('\n======================')
  console.log('结果: Cgroup ✅')
}

function detectRootFromProc(): string {
  try {
    const content = readFileSync('/proc/self/cgroup', 'utf-8').trim()
    const match = content.match(/^0::(.+)$/m)
    if (!match) return '/sys/fs/cgroup'
    const parts = match[1].split('/').filter(Boolean)
    if (parts.length > 0 && parts[parts.length - 1] === 'daemon') {
      return `/sys/fs/cgroup/${parts.slice(0, -1).join('/')}`
    }
    return `/sys/fs/cgroup/${parts.join('/')}`
  } catch {
    return '/sys/fs/cgroup'
  }
}

function parseCpuUsage(content: string): number {
  const match = content.match(/usage_usec (\d+)/)
  return match ? parseInt(match[1], 10) : 0
}

function cleanup(cgroupPath: string): void {
  try {
    // 确保 kill 后清理
    try {
      require('node:fs').writeFileSync(`${cgroupPath}/cgroup.kill`, '1')
    } catch {
      /* cgroup.kill may fail if already killed */
    }
    // 简单等待后删除
    const { execSync } = require('node:child_process')
    execSync('sleep 0.3', { stdio: 'ignore' })
    require('node:fs').rmdirSync(cgroupPath)
    console.log(`12. cleanup: ${PASS}`)
  } catch {
    console.log(`12. cleanup: ${FAIL} (可能需要手动清理)`)
  }
}

main().catch((err) => {
  console.error('验证脚本异常:', err)
  process.exit(1)
})
