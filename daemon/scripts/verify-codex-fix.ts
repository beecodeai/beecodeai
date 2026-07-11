/**
 * verify-codex-fix — 验证修复：spawn codex → attach child + wrapper → 检查 cgroup
 *
 * 模拟 CodexRuntime 的修复后行为：
 *   1. spawn codex app-server
 *   2. 找到 wrapper 的子进程（binary）
 *   3. 把 binary 和 wrapper 都 attach 到 test cgroup
 *   4. 验证 cgroup.procs 中包含两个 PID
 *   5. close + cleanup
 *
 * 复用生产代码 `getChildPids` 确保脚本和行为和实现一致。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getChildPids } from '../src/runtime/codex/process-utils'

function readProcCgroup(pid: number): string {
  try {
    const content = readFileSync(`/proc/${pid}/cgroup`, 'utf-8').trim()
    const match = content.match(/^0::(.+)$/m)
    return match ? match[1] : content.split('\n')[0] || 'unknown'
  } catch {
    return 'N/A'
  }
}

function readCgroupProcs(cgroupPath: string): number[] {
  try {
    return readFileSync(join(cgroupPath, 'cgroup.procs'), 'utf-8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(Number)
  } catch {
    return []
  }
}

async function main() {
  console.log('=== verify-codex-fix: 验证 child process attach 修复 ===\n')

  const delegatedRoot = '/sys/fs/cgroup/system.slice/beecodeai-daemon-v4.service'
  const testCgroupName = `test-codex-fix-${Date.now()}`
  const testCgroupPath = join(delegatedRoot, testCgroupName)

  try {
    // Create test cgroup
    const available = readFileSync(join(delegatedRoot, 'cgroup.controllers'), 'utf-8')
    const controllers = ['cpu', 'io', 'memory', 'pids']
      .filter((c) => available.includes(c))
      .map((c) => `+${c}`)
      .join(' ')
    writeFileSync(join(delegatedRoot, 'cgroup.subtree_control'), controllers)
    mkdirSync(testCgroupPath)
    console.log(`1. Test cgroup created: ${testCgroupPath}`)

    // Spawn codex (same as CodexRuntime does)
    const { createClient } = await import('codex-app-server-client')
    const client = await createClient({
      clientInfo: { name: 'verify-fix', version: '1.0.0' },
      env: { ...(process.env as Record<string, string>), CODEX_API_KEY: 'test-key' },
      args: ['app-server', '--listen', 'stdio://'],
    })

    const wrapperPid = client.process.pid as number
    console.log(`2. Wrapper PID: ${wrapperPid}`)

    // Get child processes via production getChildPids (scans all task/*/children)
    const childPids = getChildPids(wrapperPid)
    console.log(`3. Child PIDs: [${childPids.join(', ')}]`)

    if (childPids.length === 0) {
      console.log('   Warning: No child PIDs found — binary may not have spawned yet')
      console.log('   This may be a timing issue or SDK wrapper architecture change')
    }

    // Attach children first, then wrapper (same as CodexRuntime fix)
    console.log('\n4. Attaching to cgroup...')
    for (const pid of childPids) {
      writeFileSync(join(testCgroupPath, 'cgroup.procs'), String(pid))
      console.log(`   binary ${pid} => ${readProcCgroup(pid)}`)
    }
    writeFileSync(join(testCgroupPath, 'cgroup.procs'), String(wrapperPid))
    console.log(`   wrapper ${wrapperPid} => ${readProcCgroup(wrapperPid)}`)

    // Verify cgroup.procs
    await new Promise((r) => setTimeout(r, 100))
    const procs = readCgroupProcs(testCgroupPath)
    console.log(`\n5. cgroup.procs: [${procs.join(', ')}]`)

    const allPids = [wrapperPid, ...childPids]
    const allAttached = allPids.every((pid) => procs.includes(pid))
    console.log(`\n${'='.repeat(60)}`)
    if (allAttached) {
      console.log('Fix verified: wrapper + all children in session cgroup')
      console.log(`  ${childPids.length} binary process(es) attached correctly`)
    } else {
      const missing = allPids.filter((pid) => !procs.includes(pid))
      console.log(`FAIL: missing PIDs in cgroup: [${missing.join(', ')}]`)
    }

    // Cleanup
    await client.close()
    await new Promise((r) => setTimeout(r, 500))
    // best-effort cleanup of test cgroup
    try {
      const { rmdirSync } = await import('node:fs')
      rmdirSync(testCgroupPath)
    } catch {
      /* best-effort: cgroup directory may be auto-cleaned */
    }
  } finally {
    // Ensure test cgroup cleanup even on error
    try {
      const { rmdirSync } = await import('node:fs')
      rmdirSync(testCgroupPath)
    } catch {
      /* best-effort */
    }
  }
}

main().catch((err) => {
  console.error('Script failed:', err)
  process.exit(2)
})
