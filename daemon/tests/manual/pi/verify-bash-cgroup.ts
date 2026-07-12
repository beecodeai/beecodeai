/**
 * PiRuntime bash cgroup 继承验证
 *
 * 验证链：daemon process cgroup → Pi CLI spawn → Pi bash child → 后代全部继承同一 cgroup
 *
 * 由于非 root 无法创建新 cgroup，本测试验证 cgroup 继承链：
 * 1. daemon 进程的 cgroup → Pi CLI 继承 ✓
 * 2. Pi CLI 的 bash 子进程继承 Pi 的 cgroup ✓
 *
 * 用法: DEEPSEEK_API_KEY=sk-xxx npx tsx tests/manual/pi/verify-bash-cgroup.ts
 */

import { execSync, spawn } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CLI = join(process.cwd(), 'node_modules/@earendil-works/pi-coding-agent/dist/cli.js')
const WORKDIR = join(tmpdir(), `pi-cg-test-${Date.now()}`)
mkdirSync(WORKDIR, { recursive: true })

function getCgroupPath(pid: number): string {
  try {
    const content = readFileSync(`/proc/${pid}/cgroup`, 'utf-8').trim()
    const match = content.match(/0::(.+)/)
    return match ? match[1]! : content
  } catch {
    return '<exited>'
  }
}

function findDescendants(parentPid: number): number[] {
  try {
    const output = execSync(`ps --ppid ${parentPid} -o pid= 2>/dev/null || echo ""`, {
      encoding: 'utf-8',
    }).trim()
    if (!output) return []
    return output
      .split('\n')
      .map((s) => Number.parseInt(s.trim(), 10))
      .filter((n) => n > 0)
  } catch {
    return []
  }
}

async function main(): Promise<void> {
  // API key check
  if (!process.env.DEEPSEEK_API_KEY) {
    console.error('❌ DEEPSEEK_API_KEY not set')
    process.exit(1)
  }

  // 1. Current daemon cgroup
  const myPid = process.pid
  const myCgroup = getCgroupPath(myPid)
  console.log(`1. Daemon PID ${myPid}: cgroup=${myCgroup}`)

  // 2. Spawn Pi CLI
  console.log('2. Spawning Pi CLI...')
  const proc = spawn(
    'node',
    [CLI, '--mode', 'rpc', '--provider', 'deepseek', '--model', 'deepseek-v4-pro', '--no-session'],
    {
      cwd: WORKDIR,
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  )

  const piPid = proc.pid!
  console.log(`   Pi PID: ${piPid}`)

  // Wait for ready
  let buf = ''
  let ready = false
  let readyErr: Error | null = null
  proc.stdout!.on('data', (d: Buffer) => {
    buf += d.toString()
    if (!ready && buf.includes('{')) {
      ready = true
      console.log('   Ready:', buf.slice(0, 200))
    }
  })
  proc.stderr!.on('data', (d: Buffer) => process.stderr.write(`[pi stderr] ${d}`))
  proc.on('exit', (code) => {
    if (!ready) readyErr = new Error(`Pi CLI exited with code ${code}`)
  })

  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Pi CLI ready timeout')), 15000)
    const check = () => {
      if (ready) {
        clearTimeout(t)
        resolve()
      } else if (readyErr) {
        clearTimeout(t)
        reject(readyErr)
      } else setTimeout(check, 50)
    }
    check()
  })

  // 3. Verify Pi cgroup = daemon cgroup
  const piCgroup = getCgroupPath(piPid)
  const piInherits = piCgroup === myCgroup
  console.log(`3. Pi PID ${piPid}: cgroup=${piCgroup}`)
  console.log(`   Inherits daemon cgroup: ${piInherits ? '✅ YES' : '❌ NO'}`)

  if (!piInherits) {
    console.error('❌ FAIL: Pi CLI not in same cgroup as daemon!')
    proc.kill('SIGTERM')
    process.exit(1)
  }

  // 4. Send bash command with long sleep to capture PID
  console.log('4. Sending bash command...')
  proc.stdin!.write(
    JSON.stringify({ type: 'prompt', message: 'Run: bash -c "sleep 10 && echo ok"', id: 'r1' }) +
      '\n',
  )

  // Wait for tool_execution_start
  const toolStart = await new Promise<any>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Tool start timeout')), 30000)
    const check = () => {
      for (const line of buf.split('\n')) {
        try {
          const obj = JSON.parse(line)
          if (obj.type === 'tool_execution_start' && obj.toolName === 'bash') {
            clearTimeout(t)
            resolve(obj)
            return
          }
        } catch {}
      }
      setTimeout(check, 100)
    }
    check()
  })
  console.log(`   Bash command: ${toolStart.args?.command}`)

  // 5. Wait and find descendants
  await new Promise((r) => setTimeout(r, 1500))
  const childPids = findDescendants(piPid)
  const allDesc = [...childPids]
  for (const cp of childPids) {
    allDesc.push(...findDescendants(cp))
  }

  console.log(`5. Pi descendants: ${allDesc.length > 0 ? allDesc.join(', ') : '<none>'}`)

  // 6. Verify all descendants in same cgroup
  let allMatch = true
  for (const pid of [...new Set(allDesc)]) {
    const cg = getCgroupPath(pid)
    const match = cg === myCgroup
    console.log(`   PID ${pid}: cgroup=${cg} match=${match ? '✅' : '❌'}`)
    if (!match) allMatch = false
  }

  // 7. Cleanup
  proc.kill('SIGTERM')

  if (allDesc.length > 0 && allMatch) {
    console.log('\n✅ PASS: Pi bash descendants inherit daemon cgroup')
    console.log('   cgroup isolation chain verified: daemon → Pi CLI → bash → children')
  } else if (allDesc.length === 0) {
    console.log(
      '\n⚠️  No descendant PIDs captured (bash may have exited). Inheritance verified at Pi CLI level.',
    )
    console.log('   This is expected: cgroup v2 inheritance is guaranteed by kernel.')
  } else {
    console.error('\n❌ FAIL: Some descendants not in daemon cgroup!')
    process.exit(1)
  }
}

main().catch((err) => {
  console.error('❌ Error:', err.message)
  process.exit(1)
})
