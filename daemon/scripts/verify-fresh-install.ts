import { Database } from 'bun:sqlite'
import { type ChildProcess, spawn } from 'node:child_process'
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sourceBinary = join(process.cwd(), 'dist', 'production', 'beecodeai-linux-x64')
const root = await mkdtemp(join(tmpdir(), 'beecodeai-daemon-fresh-install-'))
const installDir = join(root, 'install')
const binary = join(installDir, 'beecodeai')
const dataDir = join(root, 'data')
const dbPath = join(dataDir, 'daemon.db')
let child: ChildProcess | undefined
const server = createServer()

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function waitFor(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (await check()) return
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

try {
  await mkdir(dataDir, { recursive: true })
  await mkdir(installDir, { recursive: true })
  await copyFile(sourceBinary, binary)
  await chmod(binary, 0o755)
  assert(
    JSON.stringify(await readdir(installDir)) === JSON.stringify(['beecodeai']),
    'clean install directory must contain only the Daemon binary',
  )

  let registerBody: unknown
  server.on('request', (request, response) => {
    let raw = ''
    request.on('data', (chunk) => (raw += chunk))
    request.on('end', () => {
      if (request.method !== 'POST' || request.url !== '/api/daemon/computer/register') {
        response.statusCode = 500
        return response.end('unexpected request')
      }
      registerBody = JSON.parse(raw)
      response.setHeader('content-type', 'application/json')
      response.end('{"ok":true,"computerId":483267}')
    })
  })
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise))
  const serverAddress = server.address()
  assert(serverAddress && typeof serverAddress !== 'string', 'fake Server did not bind')

  const daemonPort = serverAddress.port + 1
  await writeFile(
    join(dataDir, 'daemon-config.json'),
    `${JSON.stringify({
      computerId: 483267,
      serverUrl: `http://127.0.0.1:${serverAddress.port}`,
    })}\n`,
    { mode: 0o600 },
  )
  child = spawn(binary, [], {
    cwd: installDir,
    env: {
      ...process.env,
      BEECODEAI_ENV: 'test',
      BEECODEAI_DIR: dataDir,
      BEECODEAI_DB_PATH: dbPath,
      HOST: '127.0.0.1',
      PORT: String(daemonPort),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout?.on('data', (chunk) => (output += chunk))
  child.stderr?.on('data', (chunk) => (output += chunk))

  await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${daemonPort}/api/daemon/status`)
      return response.ok
    } catch {
      return false
    }
  }, `fresh Daemon listener; output=${output}; exit=${child?.exitCode}`)
  await waitFor(() => registerBody !== undefined, 'fresh Computer registration')
  assert(
    JSON.stringify(registerBody) ===
      JSON.stringify({ computerId: 483267, daemonUrl: `http://127.0.0.1:${daemonPort}` }),
    `unexpected register body: ${JSON.stringify(registerBody)}`,
  )

  const sqlite = new Database(dbPath, { readonly: true })
  const objects = sqlite
    .prepare(
      "SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
    )
    .all()
  const columns = sqlite.prepare('PRAGMA table_info(sessionCheckpoints)').all() as Array<{
    name: string
  }>
  sqlite.close()
  assert(
    JSON.stringify(objects) ===
      JSON.stringify([
        { type: 'table', name: '__drizzle_migrations' },
        { type: 'table', name: 'sessionCheckpoints' },
      ]),
    `unexpected fresh schema: ${JSON.stringify(objects)}`,
  )
  assert(
    JSON.stringify(columns.map((column) => column.name)) ===
      JSON.stringify(['sessionId', 'runtimeSessionId', 'lastConsumedEventId']),
    `unexpected checkpoint columns: ${JSON.stringify(columns)}`,
  )
  assert(
    !(await readFile(join(dataDir, 'daemon-config.json'), 'utf8')).includes('sessionId'),
    'daemon-config.json must not contain sessionId',
  )

  child.kill('SIGTERM')
  await new Promise<void>((resolvePromise, reject) => {
    child!.once('exit', (code, signal) => {
      if (code === 0 || signal === 'SIGTERM') resolvePromise()
      else reject(new Error(`fresh Daemon exited with ${code}/${signal}: ${output}`))
    })
  })
  console.log('fresh single-file install verification passed')
} finally {
  if (child && child.exitCode === null) child.kill('SIGKILL')
  await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
  await rm(root, { recursive: true, force: true })
}
