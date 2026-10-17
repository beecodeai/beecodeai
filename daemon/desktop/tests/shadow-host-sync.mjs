import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { join, resolve } from 'node:path'

/**
 * T1 影子对拍：真实 daemon 的 TS host 与 Rust host 各跑一次 hostSync，比较请求体，并断言 Rust 无副作用。
 *
 * 不落真实 secret：fixture 的 daemon-config.json 用格式合法的 dummy token；代理在内存里把
 * authorization 换成真实 token 再转发到真 Server。
 */

function parseArgs(argv) {
  const values = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) continue
    values[token.slice(2)] = argv[index + 1]
    index += 1
  }
  return values
}

const args = parseArgs(process.argv.slice(2))
function required(name) {
  const value = args[name]
  if (!value) throw new Error('missing --' + name)
  return value
}

const realDataRoot = resolve(required('real-data-root'))
const shadowBase = resolve(required('shadow-base'))
const tsCli = required('ts-cli')
const rustDesktop = required('rust-desktop')

const realConfig = JSON.parse(readFileSync(join(realDataRoot, 'daemon-config.json'), 'utf8'))
const realServerUrl = realConfig.serverUrl
const computerId = realConfig.computerId
const realToken = realConfig.computerToken
const realRuntimePath = join(realDataRoot, 'daemon.runtime.json')
if (!existsSync(realRuntimePath)) throw new Error('real daemon.runtime.json is missing: ' + realRuntimePath)

const tsFixture = join(shadowBase, '.beecodeai-shadowts')
const rsFixture = join(shadowBase, '.beecodeai-shadowrs')
const rootConfigNames = [
  '/etc/beecodeai/beecodeai-host-shadowts.json',
  '/etc/beecodeai/beecodeai-host-shadowrs.json',
]

function snapshotDir(dir) {
  const entries = []
  const walk = (relative) => {
    const full = relative ? join(dir, relative) : dir
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      const next = relative ? join(relative, entry.name) : entry.name
      if (entry.isDirectory()) walk(next)
      else if (entry.isFile()) {
        entries.push({
          path: next,
          sha256: createHash('sha256').update(readFileSync(join(dir, next))).digest('hex'),
        })
      }
    }
  }
  walk('')
  entries.sort((left, right) => left.path.localeCompare(right.path))
  return entries
}

function commandFor(cli) {
  if (cli.endsWith('.ts')) return { command: 'bun', prefix: [cli] }
  if (cli.endsWith('.mjs') || cli.endsWith('.js')) return { command: 'node', prefix: [cli] }
  return { command: cli, prefix: [] }
}

function invoke(cli, args, stdoutPath, stderrPath) {
  const target = commandFor(cli)
  const result = spawnSync(target.command, [...target.prefix, ...args], { encoding: 'utf8' })
  writeFileSync(stdoutPath, result.stdout ?? '')
  writeFileSync(stderrPath, result.stderr ?? '')
  return { status: result.status, error: result.error ? String(result.error) : null }
}

async function invokeTracked(command, args, stdoutPath, stderrPath) {
  const target = commandFor(command)
  const child = spawn(target.command, [...target.prefix, ...args])
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    stdout += chunk
  })
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  let maxChildren = 0
  const poll = setInterval(() => {
    const result = spawnSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' })
    const count = (result.stdout ?? '').split('\n').filter(Boolean).length
    if (count > maxChildren) maxChildren = count
  }, 10)
  const status = await new Promise((resolvePromise, rejectPromise) => {
    child.once('error', rejectPromise)
    child.once('exit', (code) => resolvePromise(code))
  })
  clearInterval(poll)
  writeFileSync(stdoutPath, stdout)
  writeFileSync(stderrPath, stderr)
  return { status, error: null, maxChildren }
}

const captured = []
const proxy = createServer((req, res) => {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    let record = null
    if (req.method === 'POST' && req.url === '/api/daemon/hostSync') {
      record = { raw: body.toString('utf8'), response: null, status: null }
      captured.push(record)
    }
    const target = new URL(realServerUrl)
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest
    const forwarded = send(
      {
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        method: req.method,
        path: req.url,
        headers: { ...req.headers, authorization: 'Computer ' + realToken, host: target.host },
      },
      (upstream) => {
        const responseChunks = []
        upstream.on('data', (chunk) => responseChunks.push(chunk))
        upstream.on('end', () => {
          const responseBody = Buffer.concat(responseChunks)
          if (record) {
            record.status = upstream.statusCode ?? null
            record.response = responseBody.toString('utf8')
          }
          const responseHeaders = { ...upstream.headers }
          delete responseHeaders['transfer-encoding']
          delete responseHeaders['content-length']
          delete responseHeaders['connection']
          responseHeaders['content-length'] = String(responseBody.length)
          res.writeHead(upstream.statusCode ?? 502, responseHeaders)
          res.end(responseBody)
        })
      },
    )
    forwarded.on('error', (error) => {
      res.writeHead(502)
      res.end(String(error))
    })
    forwarded.end(body)
  })
})

const failures = []
function check(condition, message) {
  if (!condition) failures.push(message)
}

await new Promise((resolvePromise, rejectPromise) => {
  proxy.once('error', rejectPromise)
  proxy.listen(0, '127.0.0.1', resolvePromise)
})
const proxyPort = proxy.address().port

try {
  rmSync(shadowBase, { recursive: true, force: true })
  mkdirSync(tsFixture, { recursive: true })
  mkdirSync(rsFixture, { recursive: true })
  const dummyToken = computerId + '.' + 'A'.repeat(43)
  const dummyConfig =
    JSON.stringify({
      serverUrl: 'http://127.0.0.1:' + proxyPort,
      computerId,
      computerToken: dummyToken,
    }) + '\n'
  for (const dir of [tsFixture, rsFixture]) {
    writeFileSync(join(dir, 'daemon.runtime.json'), readFileSync(realRuntimePath))
    writeFileSync(join(dir, 'daemon-config.json'), dummyConfig, { mode: 0o600 })
  }

  const rootAbsentBefore = rootConfigNames.map((name) => !existsSync(name))
  const rsBefore = snapshotDir(rsFixture)

  const tsRun = await invokeTracked(
    tsCli,
    ['daemon', 'host', '--data-root', tsFixture, '--json'],
    join(shadowBase, 'ts.stdout'),
    join(shadowBase, 'ts.stderr'),
  )
  const rsRun = await invokeTracked(
    rustDesktop,
    ['--daemon-host', '--data-root', rsFixture, '--once'],
    join(shadowBase, 'rust.stdout'),
    join(shadowBase, 'rust.stderr'),
  )

  const rsAfter = snapshotDir(rsFixture)
  const rootAbsentAfter = rootConfigNames.map((name) => !existsSync(name))

  check(tsRun.status === 0, 'TS host exited ' + tsRun.status + ': ' + tsRun.error)
  check(rsRun.status === 0, 'Rust host exited ' + rsRun.status + ': ' + rsRun.error)
  check(captured.length === 2, 'expected 2 hostSync requests, got ' + captured.length)
  check(
    rootAbsentBefore.every(Boolean) && rootAbsentAfter.every(Boolean),
    'shadow root configs must not exist before/after',
  )
  check(JSON.stringify(rsBefore) === JSON.stringify(rsAfter), 'Rust fixture changed (side effect)')
  check((rsRun.maxChildren ?? 0) === 0, 'Rust host spawned child processes: ' + rsRun.maxChildren)

  let equivalent = false
  let byteEqual = false
  if (captured.length === 2) {
    const parse = (value) => {
      try {
        return JSON.parse(value)
      } catch {
        return null
      }
    }
    const left = parse(captured[0].raw)
    const right = parse(captured[1].raw)
    const field = (value, key) => (value && value[key] !== undefined ? value[key] : null)
    equivalent =
      left !== null &&
      right !== null &&
      field(left, 'installedBuildId') === field(right, 'installedBuildId') &&
      field(left, 'status') === field(right, 'status') &&
      field(left, 'lastError') === field(right, 'lastError')
    byteEqual = captured[0].raw === captured[1].raw
    check(equivalent, 'hostSync bodies are not semantically equivalent')
    check(
      field(left, 'installedBuildId') !== null,
      'installedBuildId is null; daemon probe not healthy',
    )
    check(
      (captured[0].response ?? '').includes('none') && (captured[1].response ?? '').includes('none'),
      'Server did not return action:none; reset daemonTargetBuildId and retry',
    )
  }

  const evidence = {
    ok: failures.length === 0,
    realDataRoot,
    proxyPort,
    rooted: { rootAbsentBefore, rootAbsentAfter },
    ts: { status: tsRun.status },
    rust: { status: rsRun.status, maxChildren: rsRun.maxChildren },
    requests: captured,
    bodySemanticallyEquivalent: equivalent,
    bodyByteEqual: byteEqual,
    rustFixtureBefore: rsBefore,
    rustFixtureAfter: rsAfter,
    failures,
  }
  writeFileSync(join(shadowBase, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  console.log(JSON.stringify({ ok: evidence.ok, byteEqual, equivalent, failures }, null, 2))
  if (failures.length > 0) process.exitCode = 1
} finally {
  proxy.close()
}
