import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  closeSync,
  createWriteStream,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { createGzip } from 'node:zlib'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const distDir = join(repoRoot, 'dist')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const pattern = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})-[0-9a-f]{12}$/

function isBuildId(value) {
  const match = pattern.exec(value)
  if (!match) return false
  const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match
  const year = Number(yearText)
  const month = Number(monthText)
  const day = Number(dayText)
  const hour = Number(hourText)
  const minute = Number(minuteText)
  const second = Number(secondText)
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return false
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  date.setUTCHours(hour, minute, second, 0)
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second
  )
}

function generatedBuildId() {
  const now = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim()
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`Invalid Git commit ID: ${commit}`)
  return `${now}-${commit.slice(0, 12)}`
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    stdio: 'inherit',
    ...options,
  })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

function inspectServerImage(image, buildId) {
  const result = spawnSync('docker', ['image', 'inspect', image, '--format', '{{json .Config}}'], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
  const config = JSON.parse(result.stdout.trim())
  const buildIdValues = (config.Env ?? [])
    .filter((value) => value.startsWith('BEECODEAI_BUILD_ID='))
    .map((value) => value.slice('BEECODEAI_BUILD_ID='.length))
  if (buildIdValues.length !== 1 || buildIdValues[0] !== buildId) {
    throw new Error(`Server image Build ID environment mismatch: ${image}`)
  }
  if (config.Labels?.['org.opencontainers.image.revision'] !== buildId) {
    throw new Error(`Server image Build ID label mismatch: ${image}`)
  }
}

function processCompletion(child, description) {
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => {
      if (code === 0) resolve()
      else
        reject(
          new Error(
            `${description} failed${code === null ? ` with signal ${signal}` : ` with exit code ${code}`}`,
          ),
        )
    })
  })
}

async function saveCompressedImage(image, output) {
  rmSync(output, { force: true })
  const docker = spawn('docker', ['image', 'save', image], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const completion = processCompletion(docker, `docker image save ${image}`)
  const compression = pipeline(
    docker.stdout,
    createGzip(),
    createWriteStream(output, { flags: 'wx' }),
  )
  try {
    await Promise.all([completion, compression])
  } catch (error) {
    if (docker.exitCode === null && docker.signalCode === null) docker.kill()
    await Promise.allSettled([completion, compression])
    rmSync(output, { force: true })
    throw error
  }
  const stats = statSync(output)
  if (!stats.isFile() || stats.size <= 2) {
    rmSync(output, { force: true })
    throw new Error(`Server image file is empty: ${output}`)
  }
  const header = Buffer.alloc(2)
  const descriptor = openSync(output, 'r')
  try {
    readSync(descriptor, header, 0, header.length, 0)
  } finally {
    closeSync(descriptor)
  }
  if (header[0] !== 0x1f || header[1] !== 0x8b) {
    rmSync(output, { force: true })
    throw new Error(`Server image file is not gzip compressed: ${output}`)
  }
}

rmSync(distDir, { recursive: true, force: true })
mkdirSync(distDir, { recursive: true })
const buildId = Object.hasOwn(process.env, 'BEECODEAI_BUILD_ID')
  ? process.env.BEECODEAI_BUILD_ID
  : generatedBuildId()
if (!isBuildId(buildId)) throw new Error(`Invalid BEECODEAI_BUILD_ID: ${buildId}`)

const serverImage = `beecodeai-server:${buildId}`
console.log(`Building Server image: ${serverImage}`)
run('docker', [
  'build',
  '--build-arg',
  `BEECODEAI_BUILD_ID=${buildId}`,
  '-f',
  'server/Dockerfile',
  '-t',
  serverImage,
  '.',
])
inspectServerImage(serverImage, buildId)
const serverImageOutput = join(distDir, `beecodeai-server-${buildId}.docker`)
console.log(`Writing Server image: dist/beecodeai-server-${buildId}.docker`)
await saveCompressedImage(serverImage, serverImageOutput)

const daemonOutput = join(distDir, 'daemon')
run(npm, ['--prefix', 'daemon', 'run', 'build:production', '--', '--output', daemonOutput], {
  env: { ...process.env, BEECODEAI_BUILD_ID: buildId },
})
const daemonArtifacts = [
  'beecodeai-linux-x64',
  'beecodeai-linux-x64.metafile.json',
  'beecodeai-linux-x64.audit.json',
  'beecodeai-linux-arm64',
  'beecodeai-linux-arm64.metafile.json',
  'beecodeai-linux-arm64.audit.json',
  'beecodeai-darwin-arm64',
  'beecodeai-darwin-arm64.metafile.json',
  'beecodeai-darwin-arm64.audit.json',
  'beecodeai-darwin-x64',
  'beecodeai-darwin-x64.metafile.json',
  'beecodeai-darwin-x64.audit.json',
  'beecodeai-windows-x64.exe',
  'beecodeai-windows-x64.metafile.json',
  'beecodeai-windows-x64.audit.json',
]
const actualDaemonArtifacts = readdirSync(daemonOutput).sort()
if (JSON.stringify(actualDaemonArtifacts) !== JSON.stringify([...daemonArtifacts].sort())) {
  throw new Error(`Unexpected daemon output: ${actualDaemonArtifacts.join(', ')}`)
}
for (const platform of ['linux', 'darwin', 'windows']) {
  const architectures = platform === 'windows' ? ['x64'] : ['x64', 'arm64']
  for (const architecture of architectures) {
    const auditName = `beecodeai-${platform}-${architecture}.audit.json`
    const audit = JSON.parse(readFileSync(join(daemonOutput, auditName), 'utf8'))
    if (audit.buildId !== buildId) throw new Error(`Daemon ${architecture} Build ID mismatch`)
  }
}

const androidOutput = join(distDir, 'app')
run(npm, ['--prefix', 'webapp', 'run', 'build:android', '--', '--output', androidOutput], {
  env: { ...process.env, BEECODEAI_BUILD_ID: buildId },
})
if (readdirSync(androidOutput).length !== 2)
  throw new Error('Android output must contain prodDebug and devDebug APKs')

writeFileSync(join(distDir, 'build-info.json'), `${JSON.stringify({ buildId }, null, 2)}\n`)
console.log(`Build completed: ${buildId}`)
