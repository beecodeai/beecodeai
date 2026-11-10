import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  access,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { get } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  finalizeAcceptance,
  recoverTargetAfterFailure,
  signalOwnedProcess,
  terminateTargetApp,
} from './acceptance-lifecycle.mjs'
import {
  APPIUM_VERSION,
  assertSecretFile,
  parseRunnerArgs,
  WEBDRIVERIO_VERSION,
  XCUITEST_VERSION,
} from './config.mjs'
import { cleanupToolchain, stopOwnedProcesses, waitForProcessExit } from './lifecycle.mjs'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const config = parseRunnerArgs(process.argv.slice(2))
await Promise.all([assertSecretFile(config.accountFile), assertSecretFile(config.passwordFile)])
const secrets = [
  ['account', Buffer.from((await readFile(config.accountFile, 'utf8')).replace(/[\r\n]+$/, ''))],
  ['password', Buffer.from((await readFile(config.passwordFile, 'utf8')).replace(/[\r\n]+$/, ''))],
]
if (secrets.some(([, value]) => value.length === 0)) throw new Error('Secret input file is empty')
await mkdir(config.outputDir, { recursive: true })
const resultFile = path.join(config.outputDir, 'ios-acceptance-result.json')
const resultTempFile = path.join(config.outputDir, `.ios-acceptance-result-${process.pid}.tmp`)
await Promise.all([
  unlink(resultFile).catch(() => undefined),
  unlink(resultTempFile).catch(() => undefined),
])
const toolRoot = await mkdtemp(path.join(os.tmpdir(), 'beecodeai-appium-ios-'))
const appiumHome = path.join(toolRoot, 'appium-home')
const derivedData = path.join(toolRoot, 'wda-derived-data')
const serverLog = path.join(toolRoot, 'appium-server.log')
let appium
let appiumLogHandle
let executableHash
const activeClients = new Set()
let targetStage = 'login-empty'

function isAppiumReady() {
  return new Promise((resolve) => {
    const request = get(
      { hostname: '127.0.0.1', port: config.appiumPort, path: '/status' },
      (response) => {
        response.resume()
        resolve(
          response.statusCode !== undefined &&
            response.statusCode >= 200 &&
            response.statusCode < 300,
        )
      },
    )
    request.once('error', () => resolve(false))
  })
}

function exec(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...options,
      stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
    })
    const stdout = []
    const stderr = []
    child.stdout?.on('data', (chunk) => stdout.push(chunk))
    child.stderr?.on('data', (chunk) => stderr.push(chunk))
    child.once('error', reject)
    child.once('exit', (code) => {
      if (code === 0) resolve({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) })
      else reject(new Error(`${command} exited ${code}: ${Buffer.concat(stderr).toString('utf8')}`))
    })
  })
}

async function installedExecutable() {
  const { stdout } = await exec('xcrun', [
    'simctl',
    'get_app_container',
    config.udid,
    config.bundleId,
    'app',
  ])
  const appContainer = stdout.toString('utf8').trim()
  const { stdout: executableName } = await exec('plutil', [
    '-extract',
    'CFBundleExecutable',
    'raw',
    '-o',
    '-',
    path.join(appContainer, 'Info.plist'),
  ])
  return path.join(appContainer, executableName.toString('utf8').trim())
}

async function sha256(file) {
  return createHash('sha256')
    .update(await readFile(file))
    .digest('hex')
}

async function assertInstalledHash() {
  const current = await sha256(await installedExecutable())
  if (current !== executableHash)
    throw new Error('Installed target executable changed during acceptance')
}

async function client(action, secret) {
  const args = [
    path.join(scriptDir, 'client.mjs'),
    '--action',
    action,
    '--udid',
    config.udid,
    '--bundle-id',
    config.bundleId,
    '--server-url',
    config.serverUrl,
    '--appium-port',
    String(config.appiumPort),
    '--tool-root',
    toolRoot,
    '--derived-data',
    derivedData,
  ]
  const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'] })
  activeClients.add(child)
  if (secret) child.stdin.end(secret)
  else child.stdin.end()
  const stdout = []
  const stderr = []
  child.stdout.on('data', (chunk) => stdout.push(chunk))
  child.stderr.on('data', (chunk) => stderr.push(chunk))
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', resolve)
  })
  activeClients.delete(child)
  await writeFile(path.join(toolRoot, `${action}.log`), Buffer.concat(stderr), { mode: 0o600 })
  if (code !== 0) throw new Error(`iOS acceptance action failed: ${action}`)
  const result = JSON.parse(Buffer.concat(stdout).toString('utf8'))
  if (!result.passed || result.action !== action)
    throw new Error(`Invalid client result: ${action}`)
  await assertInstalledHash()
}

async function screenshot(name) {
  const file = path.join(config.outputDir, `ios-${name}.png`)
  await exec('xcrun', ['simctl', 'io', config.udid, 'screenshot', file])
  const bytes = await readFile(file)
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    throw new Error(`Invalid PNG screenshot: ${name}`)
  }
  return { file, hash: createHash('sha256').update(bytes).digest('hex') }
}

async function scanSecrets(secrets) {
  const hits = []
  async function scan(root) {
    let entries
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const file = path.join(root, entry.name)
      if (entry.isDirectory()) await scan(file)
      else if (entry.isFile() && (await stat(file)).size <= 50 * 1024 * 1024) {
        const bytes = await readFile(file)
        for (const [kind, secret] of secrets)
          if (secret.length && bytes.includes(secret)) hits.push({ kind, file })
      }
    }
  }
  await scan(toolRoot)
  await scan(config.outputDir)
  await scan(path.join(os.homedir(), 'Library', 'Logs', 'CoreSimulator'))
  return hits
}

async function listOwnedWdaProcesses() {
  const { stdout } = await exec('ps', ['-axo', 'pid=,command='])
  return stdout
    .toString('utf8')
    .split('\n')
    .flatMap((line) => {
      const match = line.trim().match(/^(\d+)\s+(.+)$/)
      if (!match?.[2].includes(derivedData)) return []
      return [{ pid: Number(match[1]) }]
    })
}

async function cleanupTools() {
  let appiumWaitFailed = false
  await cleanupToolchain({
    stopClients: async () => {
      for (const child of activeClients) {
        if (child.exitCode !== null) continue
        child.kill('SIGTERM')
        try {
          await waitForProcessExit(child, 5_000)
        } catch {
          child.kill('SIGKILL')
          await waitForProcessExit(child, 5_000)
        }
      }
      activeClients.clear()
    },
    closeLogHandle: async () => appiumLogHandle?.close(),
    terminateAppium: async () => {
      if (appium?.exitCode === null) await signalOwnedProcess(process.kill, -appium.pid, 'SIGTERM')
    },
    waitAppium: async () => {
      try {
        await waitForProcessExit(appium, 10_000)
      } catch (error) {
        appiumWaitFailed = true
        throw error
      }
    },
    recoverAppium: async () => {
      if (!appiumWaitFailed || !appium || appium.exitCode !== null) return
      await signalOwnedProcess(process.kill, -appium.pid, 'SIGKILL')
      await waitForProcessExit(appium, 10_000)
    },
    stopWda: async () =>
      stopOwnedProcesses({
        listOwnedProcesses: listOwnedWdaProcesses,
        terminateProcess: async (pid) => signalOwnedProcess(process.kill, pid, 'SIGTERM'),
      }),
    uninstallWda: async () => {
      await exec('xcrun', [
        'simctl',
        'uninstall',
        config.udid,
        'com.facebook.WebDriverAgentRunner.xctrunner',
      ]).catch(() => undefined)
    },
    removeTools: async () => rm(toolRoot, { recursive: true, force: true }),
  })
}

async function recoverTarget() {
  await recoverTargetAfterFailure({
    stage: targetStage,
    logout: async () => {
      await client('profile')
      await client('logout')
      targetStage = 'logged-out'
    },
    terminate: async () =>
      terminateTargetApp({
        execCommand: exec,
        udid: config.udid,
        bundleId: config.bundleId,
      }),
  })
}

function errorSummary(error) {
  const messages = []
  const visit = (value) => {
    if (!(value instanceof Error)) return
    messages.push(value.message)
    if (value instanceof AggregateError) for (const nested of value.errors) visit(nested)
    if (value.cause instanceof Error) visit(value.cause)
  }
  visit(error)
  return [...new Set(messages)].join('; ')
}

let businessError
let candidateResult
try {
  executableHash = await sha256(await installedExecutable())
  await writeFile(path.join(toolRoot, 'package.json'), '{"private":true,"type":"module"}\n')
  await exec(
    'npm',
    [
      'install',
      '--no-audit',
      '--no-fund',
      '--no-save',
      '--package-lock=false',
      `appium@${APPIUM_VERSION}`,
      `webdriverio@${WEBDRIVERIO_VERSION}`,
    ],
    { cwd: toolRoot },
  )
  const appiumBin = path.join(toolRoot, 'node_modules', '.bin', 'appium')
  await exec(appiumBin, ['driver', 'install', `xcuitest@${XCUITEST_VERSION}`], {
    env: { ...process.env, APPIUM_HOME: appiumHome },
    cwd: toolRoot,
  })
  appiumLogHandle = await open(serverLog, 'w', 0o600)
  appium = spawn(
    appiumBin,
    ['--address', '127.0.0.1', '--port', String(config.appiumPort), '--log-level', 'error'],
    {
      cwd: toolRoot,
      env: { ...process.env, APPIUM_HOME: appiumHome },
      detached: true,
      stdio: ['ignore', appiumLogHandle.fd, appiumLogHandle.fd],
    },
  )
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      await access(serverLog)
      if (await isAppiumReady()) break
    } catch {
      // The bounded readiness loop below owns startup failure handling.
    }
    if (attempt === 39) throw new Error('Appium server did not become ready')
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  await terminateTargetApp({
    execCommand: exec,
    udid: config.udid,
    bundleId: config.bundleId,
  })
  await exec('xcrun', ['simctl', 'launch', config.udid, config.bundleId])
  await client('connect')
  await client('precheck')
  await client('account', secrets[0][1])
  targetStage = 'credentials-present'
  await client('password', secrets[1][1])
  targetStage = 'login-submitted'
  await client('login')
  targetStage = 'authenticated'
  await exec('xcrun', ['simctl', 'terminate', config.udid, config.bundleId])
  await exec('xcrun', ['simctl', 'launch', config.udid, config.bundleId])
  await client('home')
  const home = await screenshot('home')
  await client('profile')
  const profile = await screenshot('profile')
  await client('logout')
  targetStage = 'logged-out'
  await exec('xcrun', ['simctl', 'terminate', config.udid, config.bundleId])
  await exec('xcrun', ['simctl', 'launch', config.udid, config.bundleId])
  await client('login-state')
  const login = await screenshot('login')
  if (new Set([login.hash, home.hash, profile.hash]).size !== 3)
    throw new Error('Screenshot hashes are not distinct')
  const hits = await scanSecrets(secrets)
  if (hits.length) throw new Error(`Secret persistence scan failed with ${hits.length} hit(s)`)
  candidateResult = { executableHash, screenshots: { login, home, profile }, secretHitCount: 0 }
} catch (error) {
  try {
    const hits = await scanSecrets(secrets)
    businessError = new Error(
      `${error instanceof Error ? error.message : String(error)}; secretHitCount=${hits.length}`,
      { cause: error instanceof Error ? error : undefined },
    )
  } catch (scanError) {
    businessError = new AggregateError(
      [error, scanError],
      'iOS acceptance failed and the secret persistence scan could not complete',
    )
  }
}

try {
  await finalizeAcceptance({
    businessError,
    recoverFailure: recoverTarget,
    cleanup: cleanupTools,
    deleteInputs: async () => {
      if (config.deleteInputs)
        await Promise.all([unlink(config.accountFile), unlink(config.passwordFile)])
    },
    publishSuccess: async () => {
      await writeFile(resultTempFile, `${JSON.stringify(candidateResult, null, 2)}\n`)
      await rename(resultTempFile, resultFile)
    },
  })
} catch (error) {
  await unlink(resultTempFile).catch(() => undefined)
  process.stderr.write(`${errorSummary(error)}\n`)
  process.exitCode = 1
}
