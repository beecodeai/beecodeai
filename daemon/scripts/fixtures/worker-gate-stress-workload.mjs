import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const options = new Map()
for (let index = 2; index < process.argv.length; index += 2) {
  options.set(process.argv[index], process.argv[index + 1])
}

const sessionId = Number(required('--session-id'))
const daemonUrl = required('--daemon-url')
const outputPath = required('--output')
const port = Number(required('--port'))
const selfCgroup = readCgroup(process.pid)

const child = spawn(
  process.execPath,
  [
    '-e',
    `const { spawn } = require('node:child_process');
     spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
     setInterval(() => {}, 1000);`,
  ],
  { stdio: 'ignore' },
)

const grandchildPid = await waitForGrandchild(child.pid)
writeFileSync(
  outputPath,
  JSON.stringify({
    rootPid: process.pid,
    childPid: child.pid,
    grandchildPid,
    cgroups: [selfCgroup, readCgroup(child.pid), readCgroup(grandchildPid)],
  }),
)

const bootstrapResponse = await post('/api/daemon/runtimeWorker/bootstrap', {
  sessionId,
  pid: process.pid,
  port,
})
if (!bootstrapResponse.ok) throw new Error(`bootstrap failed: ${await bootstrapResponse.text()}`)
const config = await bootstrapResponse.json()
if (config.sessionId !== sessionId)
  throw new Error(`bootstrap session mismatch: ${config.sessionId}`)

const startupResponse = await post('/api/daemon/runtimeWorker/startupResult', {
  status: 'started',
  sessionId,
  runtimeSessionId: `stress-${sessionId}`,
})
if (!startupResponse.ok) throw new Error(`startupResult failed: ${await startupResponse.text()}`)

setInterval(() => undefined, 1000)

function required(name) {
  const value = options.get(name)
  if (!value) throw new Error(`missing ${name}`)
  return value
}

function readCgroup(pid) {
  return readFileSync(`/proc/${pid}/cgroup`, 'utf8').trim()
}

async function waitForGrandchild(pid) {
  const path = `/proc/${pid}/task/${pid}/children`
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const value = readFileSync(path, 'utf8').trim().split(/\s+/)[0]
    if (value) return Number(value)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`grandchild did not start for child ${pid}`)
}

function post(path, body) {
  return fetch(`${daemonUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}
