#!/usr/bin/env npx tsx
/**
 * verify-cpu-breaker-signals.ts — CPU 熔断信号实验验证
 *
 * 创建临时 cgroup (0.5 core quota) 运行多种负载，采样 cpu.stat。
 * 用法: npx tsx scripts/verify-cpu-breaker-signals.ts
 * 输出: tmp/cpu-experiment-v2/report.md
 */

import { execSync, spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const QUOTA = '50000 100000' // 0.5 core
const CG = '/sys/fs/cgroup/system.slice/cpu-breaker-exp'
const RUN_S = 15
const OUT = join(process.cwd(), 'tmp', 'cpu-experiment-v2')

function su(cmd: string) {
  return execSync(`sudo ${cmd}`, { encoding: 'utf-8', timeout: 15_000 })
}

function cgInit() {
  try {
    su(`rmdir ${CG}`)
  } catch {
    /* */
  }
  su(`mkdir -p ${CG}`)
  su(`sh -c 'echo "${QUOTA}" > ${CG}/cpu.max'`)
}

function cgDone() {
  try {
    su(`rmdir ${CG}`)
  } catch {
    /* */
  }
}

interface Workload {
  name: string
  cmd: string
  appendHz?: number
}

const workloads: Workload[] = [
  {
    name: 'deadloop-no-output',
    cmd: `node -e 'const e=Date.now()+18000;let x=0;while(Date.now()<e){x=(x+Math.sqrt(x+1))%1e6}'`,
  },
  {
    name: 'deadloop-with-stdout',
    cmd: `node -e 'const e=Date.now()+18000;let x=0;while(Date.now()<e){x++;if(x%10000===0)process.stdout.write(".")}'`,
    appendHz: 100,
  },
  { name: 'stress-1', cmd: 'stress-ng --cpu 1 --timeout 16s --quiet' },
  { name: 'stress-2', cmd: 'stress-ng --cpu 2 --timeout 16s --quiet' },
  { name: 'stress-4', cmd: 'stress-ng --cpu 4 --timeout 16s --quiet' },
  {
    name: 'npm-typecheck',
    cmd: `cd ${process.cwd()} && rm -f tsconfig.tsbuildinfo && node ./node_modules/typescript/bin/tsc --noEmit`,
  },
  {
    name: 'tar-pigz',
    cmd: 'dd if=/dev/urandom of=/tmp/x.dat bs=1M count=100 2>/dev/null && pigz -c /tmp/x.dat > /tmp/x.dat.gz && rm -f /tmp/x.dat /tmp/x.dat.gz',
  },
  { name: 'idle-with-output', cmd: 'sleep 16', appendHz: 3 },
]

async function run(wl: Workload) {
  console.log(`\n[run] ${wl.name}`)
  cgInit()

  // bash wrapper: writes its PID to cgroup, then execs workload
  const proc = spawn(
    'bash',
    ['-c', `echo $$ | sudo tee ${CG}/cgroup.procs > /dev/null && exec ${wl.cmd}`],
    { stdio: 'pipe' },
  )
  await sleep(500)

  const samples: Array<{
    t: number
    u: number
    ur: number
    sy: number
    p: number
    th: number
    ps: number
    ac: number
  }> = []
  let ac = 0,
    la = Date.now()
  const endT = Date.now() + RUN_S * 1000
  const ai = wl.appendHz ? 1000 / wl.appendHz : 0

  while (Date.now() < endT) {
    await sleep(1000)
    const now = Date.now()
    let u = 0,
      ur = 0,
      sy = 0,
      p = 0,
      th = 0,
      ps = 0
    try {
      const s = su(`cat ${CG}/cpu.stat`)
      for (const l of s.split('\n')) {
        const i = l.indexOf(' ')
        if (i < 0) continue
        const k = l.slice(0, i),
          v = parseInt(l.slice(i + 1), 10) || 0
        if (k === 'usage_usec') u = v
        else if (k === 'user_usec') ur = v
        else if (k === 'system_usec') sy = v
        else if (k === 'nr_periods') p = v
        else if (k === 'nr_throttled') th = v
      }
    } catch {
      /* */
    }
    try {
      ps = parseFloat((su(`cat ${CG}/cpu.pressure`).match(/some avg10=([\d.]+)/) || ['', '0'])[1])
    } catch {
      /* */
    }

    if (ai > 0) {
      const n = Math.floor((now - la) / ai)
      if (n > 0) {
        ac += n
        la = now
      }
    }

    samples.push({ t: now, u, ur, sy, p, th, ps, ac })
  }

  proc.kill('SIGKILL')
  await sleep(500)
  cgDone()

  // compute stats
  let cpS = 0,
    trS = 0,
    psS = 0,
    urS = 0,
    sus = 0,
    n = 0
  for (let i = 1; i < samples.length; i++) {
    const dt = (samples[i].t - samples[i - 1].t) / 1000
    if (dt <= 0) continue
    const du = samples[i].u - samples[i - 1].u
    const dp = samples[i].p - samples[i - 1].p
    const dth = samples[i].th - samples[i - 1].th
    const dur = samples[i].ur - samples[i - 1].ur
    const cp = (du / (dt * 1e6)) * 100
    const tr = dp > 0 ? dth / dp : 0
    cpS += cp
    trS += tr
    psS += samples[i].ps
    urS += du > 0 ? dur / du : 0
    if (tr >= 0.7) sus++
    n++
  }
  const ar =
    samples.length >= 2
      ? (samples.at(-1)!.ac - samples[0].ac) / ((samples.at(-1)!.t - samples[0].t) / 1000)
      : 0

  const r = {
    name: wl.name,
    cpuPct: n ? cpS / n : 0,
    thrR: n ? trS / n : 0,
    press: n ? psS / n : 0,
    usrR: n ? urS / n : 0,
    susPct: n ? (sus / n) * 100 : 0,
    appR: ar,
    n,
  }
  console.log(
    `  cpu%:${r.cpuPct.toFixed(1)} thr:${r.thrR.toFixed(3)} press:${r.press.toFixed(1)} usr/us:${r.usrR.toFixed(3)} sus:${r.susPct.toFixed(0)}% app/s:${r.appR.toFixed(0)}`,
  )
  return r
}

async function main() {
  console.log('=== CPU 熔断信号实验 (0.5 core, 15s) ===\n')
  mkdirSync(OUT, { recursive: true })

  const res: Awaited<ReturnType<typeof run>>[] = []
  for (const w of workloads) {
    try {
      res.push(await run(w))
    } catch (e) {
      console.log(`[FAIL] ${w.name}: ${e}`)
    }
    await sleep(1500)
  }

  console.log('\n| 场景 | cpu% | thrRatio | pressure | usr/usec | sus% | app/s |')
  console.log('|------|------|----------|----------|----------|------|-------|')
  for (const r of res) {
    console.log(
      `| ${r.name} | ${r.cpuPct.toFixed(1)} | ${r.thrR.toFixed(3)} | ${r.press.toFixed(1)} | ${r.usrR.toFixed(3)} | ${r.susPct.toFixed(0)}% | ${r.appR.toFixed(0)} |`,
    )
  }

  // analysis
  const loop = res.filter((r) => r.name.includes('dead') || r.name.includes('stress'))
  const build = res.filter((r) => r.name.includes('typecheck') || r.name.includes('tar'))
  if (loop.length && build.length) {
    const lt = loop.reduce((s, r) => s + r.thrR, 0) / loop.length
    const bt = build.reduce((s, r) => s + r.thrR, 0) / build.length
    console.log(`\n=== 区分度 ===`)
    console.log(`死循环 thr 均值: ${lt.toFixed(3)}`)
    console.log(`构建 thr 均值: ${bt.toFixed(3)}`)
    console.log(`差距: ${Math.abs(lt - bt).toFixed(3)}`)
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
