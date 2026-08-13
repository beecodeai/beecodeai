import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import process from 'node:process'

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => resolve(address.port))
    })
    server.on('error', reject)
  })
}

async function waitFor(url) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(url)
      if (response.ok) return
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out waiting for ${url}`)
}

const serverPort = await freePort()
const webappPort = await freePort()
const serverUrl = `http://127.0.0.1:${serverPort}`
const webappUrl = `http://127.0.0.1:${webappPort}`
const children = []

function start(command, args, env = {}) {
  const child = spawn(command, args, {
    stdio: 'inherit',
    env: { ...process.env, ...env },
  })
  children.push(child)
  return child
}

function cleanup() {
  for (const child of children) child.kill('SIGTERM')
}

process.on('SIGINT', () => {
  cleanup()
  process.exit(130)
})
process.on('SIGTERM', cleanup)

try {
  start(process.execPath, ['tests/e2e/fake-computer-server.mjs'], {
    FAKE_SERVER_PORT: String(serverPort),
  })
  start('npm', ['run', 'preview', '--', '--host', '127.0.0.1', '--port', String(webappPort)])
  await Promise.all([waitFor(`${serverUrl}/__test/requests`), waitFor(webappUrl)])

  const playwright = spawn(
    'npx',
    [
      'playwright',
      'test',
      'tests/e2e/setup.spec.ts',
      'tests/e2e/fixtures.spec.ts',
      'tests/e2e/computers.spec.ts',
      'tests/e2e/ownership.spec.ts',
      'tests/e2e/task-session.spec.ts',
      ...process.argv.slice(2),
    ],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        PLAYWRIGHT_BASE_URL: webappUrl,
        PLAYWRIGHT_SERVER_URL: serverUrl,
      },
    },
  )
  const status = await new Promise((resolve) => playwright.on('exit', resolve))
  if (status !== 0) process.exitCode = status ?? 1
} finally {
  cleanup()
}
