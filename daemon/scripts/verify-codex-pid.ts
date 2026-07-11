/**
 * verify-codex-pid — 验证 codex-app-server-client SDK 的 client.process.pid 可靠性
 *
 * 针对 #199 的 H1 假设：client.process.pid 是否可能为 null/undefined？
 *
 * 测试：
 * 1. 多次 spawn codex app-server，检查每次 pid 值
 * 2. 检查 pid 的类型是否为 number
 * 3. 检查 spawn 后进程的 cgroup 初始位置
 * 4. 尝试无 API key 场景（应 spawn 成功，初始化失败）
 */

import { readFileSync } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ITERATIONS = 10
const results: Array<{
  iteration: number
  pid: unknown
  pidType: string
  pidIsNumber: boolean
  cgroup: string
  error?: string
}> = []

async function main() {
  console.log('=== verify-codex-pid: 验证 client.process.pid 可靠性 ===\n')
  console.log(`环境: Node ${process.version}, PID ${process.pid}`)
  console.log(`本进程 cgroup: ${readProcCgroup(process.pid)}\n`)

  let succeeded = 0
  let failed = 0
  const errors: string[] = []

  for (let i = 0; i < ITERATIONS; i++) {
    console.log(`\n--- 迭代 ${i + 1}/${ITERATIONS} ---`)

    const testDir = mkdtempSync(join(tmpdir(), 'codex-pid-test-'))
    let client: { process: { pid?: number }; close(): Promise<void> } | null = null

    try {
      // 延迟 import 模拟真实使用场景
      const { createClient } = await import('codex-app-server-client')

      const startTime = Date.now()
      client = await createClient({
        clientInfo: { name: 'verify-codex-pid', version: '1.0.0' },
        cwd: testDir,
        env: {
          ...process.env as Record<string, string>,
          CODEX_API_KEY: 'test-fake-key-for-pid-verification',
        },
        args: ['app-server', '--listen', 'stdio://'],
      })
      const initMs = Date.now() - startTime

      // 检查 pid
      const pid = client.process.pid
      const pidType = typeof pid
      const pidIsNumber = pidType === 'number'
      const cgroup = pidIsNumber ? readProcCgroup(pid as number) : 'N/A'

      console.log(`  init: ${initMs}ms, pid=${pid}, type=${pidType}, isNumber=${pidIsNumber}`)
      console.log(`  cgroup: ${cgroup}`)

      if (pidIsNumber) {
        console.log(`  ✓ PASS`)
        succeeded++
      } else {
        console.log(`  ✗ FAIL: pid is ${pidType}, value=${pid}`)
        failed++
        errors.push(`Iter ${i + 1}: pid is ${pidType} (${pid})`)
      }

      results.push({ iteration: i + 1, pid, pidType, pidIsNumber, cgroup })
    } catch (err) {
      // 预期可能因 API key 无效导致 initialize 失败，但 spawn 已完成
      const msg = err instanceof Error ? err.message : String(err)
      console.log(`  init error: ${msg}`)

      if (client) {
        try {
          // 即便初始化失败，client 可能仍有 process 引用
          const pid = client.process.pid
          const pidType = typeof pid
          const pidIsNumber = pidType === 'number'
          console.log(`  after init error: pid=${pid}, type=${pidType}`)

          if (pidIsNumber) {
            // 进程可能已经退出，检查 exitCode
            console.log(`  process exitCode=${(client.process as { exitCode?: number }).exitCode}`)
          }
        } catch (e2) {
          console.log(`  cannot read pid after error: ${e2}`)
        }
      }

      results.push({
        iteration: i + 1,
        pid: 'init_error',
        pidType: 'error',
        pidIsNumber: false,
        cgroup: 'N/A',
        error: msg,
      })
      failed++
      errors.push(`Iter ${i + 1}: ${msg}`)
    } finally {
      // cleanup
      if (client) {
        try {
          await client.close()
          // 等待进程完全退出
          await new Promise((r) => setTimeout(r, 200))
          console.log('  close: done')
        } catch (e) {
          console.log(`  close error: ${e}`)
        }
      }
      try {
        rmSync(testDir, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  }

  // ─── 报告 ───
  console.log(`\n${'='.repeat(60)}`)
  console.log(`总结: ${ITERATIONS} 次迭代, ${succeeded} 成功, ${failed} 失败`)
  console.log(`\n详细结果:`)
  for (const r of results) {
    console.log(`  #${r.iteration}: pid=${r.pid} type=${r.pidType} isNum=${r.pidIsNumber} cgroup=${r.cgroup}${r.error ? ` err=${r.error}` : ''}`)
  }

  if (failed > 0) {
    console.log(`\n错误汇总:`)
    for (const e of errors) {
      console.log(`  - ${e}`)
    }
  }

  // Exit non-zero if any failures (for CI)
  if (failed > 0) {
    process.exit(1)
  }
}

function readProcCgroup(pid: number): string {
  try {
    const content = readFileSync(`/proc/${pid}/cgroup`, 'utf-8').trim()
    // 格式: 0::/path/to/cgroup
    const match = content.match(/^0::(.+)$/m)
    return match ? match[1] : content.split('\n')[0] || 'unknown'
  } catch {
    return 'N/A'
  }
}

main().catch((err) => {
  console.error('Script failed:', err)
  process.exit(2)
})
