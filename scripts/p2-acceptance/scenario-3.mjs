import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { rpc } from './environment.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function readPids(path) {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    try {
      const values = (await readFile(path, 'utf8')).trim().split(/\s+/).map(Number)
      if (values.length === 2 && values.every(Number.isInteger)) return values
    } catch {}
    await sleep(10)
  }
  throw new Error('heavy child PID file deadline exceeded')
}

function assertGone(pid) {
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
}

function parseCliFailure(error) {
  const stderr = error?.result?.stderr?.trim()
  if (!stderr) throw error
  return JSON.parse(stderr.split(/\r?\n/).at(-1))
}

export async function scenario3(env, runId) {
  const started = Date.now()
  const name = `st6-heavy-${runId}`.slice(0, 63)
  const pidFile = join(env.root, 'artifacts', `${name}.pids`)
  const resource = (await rpc('computer/resource', { computerId: env.computerId })).body
  assert.equal(resource.isolation, 'cgroup')
  assert.equal(resource.fallbackReason, null)

  const script = `const {spawn}=require('node:child_process');const fs=require('node:fs');const c=spawn('sleep',['60']);fs.writeFileSync(${JSON.stringify(pidFile)},process.pid+' '+c.pid);setInterval(()=>{},1000)`
  const startedHeavy = await env.cli(['heavy', name, '--', process.execPath, '-e', script])
  assert.equal(startedHeavy.name, name)
  assert.equal(startedHeavy.status, 'started')
  const [leaderPid, grandchildPid] = await readPids(pidFile)
  assert.equal(leaderPid, startedHeavy.pid)

  const cgroupPath = join(env.cgroupRoot, 'heavy', name)
  const membershipPaths = {}
  for (const pid of [leaderPid, grandchildPid]) {
    const membership = (await readFile(`/proc/${pid}/cgroup`, 'utf8')).trim()
    assert.match(membership, new RegExp(`/heavy/${name}$`))
    membershipPaths[pid] = membership.slice('0::'.length)
  }
  const listed = await env.cli(['heavy', 'ls'])
  const item = listed.items.find((entry) => entry.name === name)
  assert(item)
  assert.equal(item.alive, true)
  assert(item.pidsCurrent >= 2)
  const serverResource = (await rpc('computer/resource', { computerId: env.computerId })).body
  assert(serverResource.heavyWorkloads.some((entry) => entry.name === name && entry.alive))

  let duplicateFailure
  try {
    await env.cli(['heavy', name, '--', 'sleep', '60'])
    assert.fail('duplicate heavy start unexpectedly succeeded')
  } catch (error) {
    duplicateFailure = parseCliFailure(error)
  }
  assert.match(duplicateFailure.message, /已在运行中/)
  assert.equal((await env.cli(['heavy', 'ls'])).items.filter((entry) => entry.name === name).length, 1)

  const heavyRoot = join(env.cgroupRoot, 'heavy')
  const heavyEventsPath = join(heavyRoot, 'cgroup.events')
  assert.match(await readFile(heavyEventsPath, 'utf8'), /^populated 1$/m)
  const heavyRootPidsBeforeStop = Number(await readFile(join(heavyRoot, 'pids.current'), 'utf8'))
  assert(heavyRootPidsBeforeStop > 0)
  await env.cli(['heavy', 'stop', name])
  const heavyEventsAfterStop = await readFile(heavyEventsPath, 'utf8')
  assert.match(heavyEventsAfterStop, /^populated 0$/m)
  const heavyRootPidsAfterStop = Number(await readFile(join(heavyRoot, 'pids.current'), 'utf8'))
  assert.equal(heavyRootPidsAfterStop, 0)
  for (const pid of [leaderPid, grandchildPid]) assertGone(pid)
  await assert.rejects(stat(cgroupPath), { code: 'ENOENT' })
  assert.equal((await env.cli(['heavy', 'ls'])).items.some((entry) => entry.name === name), false)

  let missingFailure
  try {
    await env.cli(['heavy', 'stop', name])
    assert.fail('second heavy stop unexpectedly succeeded')
  } catch (error) {
    missingFailure = parseCliFailure(error)
  }
  assert.match(missingFailure.message, /不存在/)

  const placementRuns = [{
    name,
    leaderPid,
    grandchildPid,
    membershipPaths,
    stop: {
      populated: Number(heavyEventsAfterStop.match(/^populated (\d+)$/m)[1]),
      heavyRootPidsBeforeStop,
      heavyRootPidsAfterStop,
      workloadDirRemoved: true,
      leaderGone: true,
      grandchildGone: true,
    },
  }]
  for (let iteration = 2; iteration <= 5; iteration += 1) {
    const repeatedName = `${name.slice(0, 61)}-${iteration}`
    const repeatedPidFile = join(env.root, 'artifacts', `${repeatedName}.pids`)
    const repeatedScript = `const {spawn}=require('node:child_process');const fs=require('node:fs');const c=spawn('sleep',['60']);fs.writeFileSync(${JSON.stringify(repeatedPidFile)},process.pid+' '+c.pid);setInterval(()=>{},1000)`
    const repeatedStart = await env.cli([
      'heavy',
      repeatedName,
      '--',
      process.execPath,
      '-e',
      repeatedScript,
    ])
    const [repeatedLeader, repeatedGrandchild] = await readPids(repeatedPidFile)
    assert.equal(repeatedStart.pid, repeatedLeader)
    const repeatedMembershipPaths = {}
    for (const pid of [repeatedLeader, repeatedGrandchild]) {
      const membership = (await readFile(`/proc/${pid}/cgroup`, 'utf8')).trim()
      assert.match(membership, new RegExp(`/heavy/${repeatedName}$`))
      repeatedMembershipPaths[pid] = membership.slice('0::'.length)
    }
    const repeatedPidsBeforeStop = Number(await readFile(join(heavyRoot, 'pids.current'), 'utf8'))
    assert(repeatedPidsBeforeStop > 0)
    await env.cli(['heavy', 'stop', repeatedName])
    const repeatedEventsAfterStop = await readFile(heavyEventsPath, 'utf8')
    assert.match(repeatedEventsAfterStop, /^populated 0$/m)
    const repeatedPidsAfterStop = Number(await readFile(join(heavyRoot, 'pids.current'), 'utf8'))
    assert.equal(repeatedPidsAfterStop, 0)
    for (const pid of [repeatedLeader, repeatedGrandchild]) assertGone(pid)
    await assert.rejects(stat(join(env.cgroupRoot, 'heavy', repeatedName)), { code: 'ENOENT' })
    placementRuns.push({
      name: repeatedName,
      leaderPid: repeatedLeader,
      grandchildPid: repeatedGrandchild,
      membershipPaths: repeatedMembershipPaths,
      stop: {
        populated: Number(repeatedEventsAfterStop.match(/^populated (\d+)$/m)[1]),
        heavyRootPidsBeforeStop: repeatedPidsBeforeStop,
        heavyRootPidsAfterStop: repeatedPidsAfterStop,
        workloadDirRemoved: true,
        leaderGone: true,
        grandchildGone: true,
      },
    })
  }

  return {
    id: 3,
    name: 'heavy cgroup lifecycle',
    ok: true,
    durationMs: Date.now() - started,
    productPath: 'compiled CLI → real Daemon → delegated cgroup v2',
    assertions: [
      'Daemon reported cgroup isolation without fallback',
      'five immediate-fork runs attached every leader and grandchild to the named heavy cgroup',
      'duplicate start failed without creating another workload',
      'stop changed cgroup.events to populated=0, removed both processes and the workload cgroup; second stop failed',
    ],
    evidence: { placementRuns, listedPidsCurrentDuringFirstRun: item.pidsCurrent },
    cleanup: { ok: true },
  }
}
