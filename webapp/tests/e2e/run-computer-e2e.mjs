import { createServer } from 'node:net'
import process from 'node:process'
import { startOwnedProcess, stopOwnedProcesses, waitForProcessExit } from './process-tree.mjs'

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
  const child = startOwnedProcess(command, args, {
    stdio: 'inherit',
    env: { ...process.env, ...env },
  })
  children.push(child)
  return child
}

let cleanupPromise
function cleanup() {
  cleanupPromise ??= stopOwnedProcesses(children)
  return cleanupPromise
}

for (const [signal, exitCode] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
]) {
  process.on(signal, async () => {
    await cleanup()
    process.exit(exitCode)
  })
}

try {
  start(process.execPath, ['tests/e2e/fake-computer-server.mjs'], {
    FAKE_SERVER_PORT: String(serverPort),
    FAKE_SKILL_VISUALS: '1',
  })
  start('npm', ['run', 'preview', '--', '--host', '127.0.0.1', '--port', String(webappPort)])
  await Promise.all([waitFor(`${serverUrl}/__test/requests`), waitFor(webappUrl)])

  const playwright = start(
    'npx',
    [
      'playwright',
      'test',
      'tests/e2e/setup.spec.ts',
      'tests/e2e/fixtures.spec.ts',
      'tests/e2e/strict-human-protocol.spec.ts',
      'tests/e2e/computers.spec.ts',
      'tests/e2e/daemon-upgrade.spec.ts',
      'tests/e2e/task-draft-persistence.spec.ts',
      'tests/e2e/skills.spec.ts',
      'tests/e2e/agent-runtime-picker.spec.ts',
      'tests/e2e/agent-tools-mode.spec.ts',
      'tests/e2e/ownership.spec.ts',
      'tests/e2e/task-session.spec.ts',
      'tests/e2e/task-search.spec.ts',
      'tests/e2e/search-management.spec.ts',
      'tests/e2e/session-state-visuals.spec.ts',
      'tests/e2e/session-starting-state.spec.ts',
      'tests/e2e/task-card-visuals.spec.ts',
      'tests/e2e/task-list-loading.spec.ts',
      'tests/e2e/desktop-layout.spec.ts',
      'tests/e2e/goose-message-consistency.spec.ts',
      'tests/e2e/dsh-run-code.spec.ts',
      'tests/e2e/pi-file-tools.spec.ts',
      'tests/e2e/markdown-typography.spec.ts',
      'tests/e2e/circuit-breaker-notice.spec.ts',
      'tests/e2e/pr-computer-selection.spec.ts',
      'tests/e2e/pr-merge-status.spec.ts',
      ...process.argv.slice(2),
    ],
    {
      PLAYWRIGHT_BASE_URL: webappUrl,
      PLAYWRIGHT_SERVER_URL: serverUrl,
    },
  )
  const { code } = await waitForProcessExit(playwright)
  if (code !== 0) process.exitCode = code ?? 1
} finally {
  await cleanup()
}
