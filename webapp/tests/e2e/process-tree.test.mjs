import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import test from 'node:test'
import { startOwnedProcess, stopOwnedProcesses, waitForProcessExit } from './process-tree.mjs'

test('a normally exited process remains safe to clean up', async () => {
  const child = startOwnedProcess(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
  assert.deepEqual(await waitForProcessExit(child), { code: 0, signal: null })
  await stopOwnedProcesses([child])
})

test('a child failure is preserved for the runner exit code', async () => {
  const child = startOwnedProcess(process.execPath, ['-e', 'process.exit(7)'], { stdio: 'ignore' })
  assert.deepEqual(await waitForProcessExit(child), { code: 7, signal: null })
  await stopOwnedProcesses([child])
})

test('termination stops the complete process group and releases its grandchild port', async () => {
  const source = `
    const { spawn } = require('node:child_process')
    const child = spawn(process.execPath, ['-e', \`
      const server = require('node:net').createServer()
      server.listen(0, '127.0.0.1', () => console.log(server.address().port))
    \`], { stdio: ['ignore', 'pipe', 'inherit'] })
    child.stdout.pipe(process.stdout)
    setInterval(() => {}, 1000)
  `
  const child = startOwnedProcess(process.execPath, ['-e', source], {
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const [chunk] = await once(child.stdout, 'data')
  const port = Number(String(chunk).trim())
  assert.ok(Number.isInteger(port) && port > 0)

  await stopOwnedProcesses([child])

  const probe = createServer()
  await new Promise((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(port, '127.0.0.1', resolve)
  })
  await new Promise((resolve) => probe.close(resolve))
})
