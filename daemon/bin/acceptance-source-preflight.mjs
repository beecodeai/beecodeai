import { execFile } from 'node:child_process'
import { lstat, readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  ACCEPTANCE_CONFIG_NAMES,
  ACCEPTANCE_SECRET_NAMES,
  parseAcceptanceEnv,
  runtimePreflightPlan,
  validateEnvFileMode,
} from '../src/acceptance/production/preflight.js'

const execFileAsync = promisify(execFile)
const daemonRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const repositoryRoot = dirname(daemonRoot)
const frozenIntegrationSha = 'c9ccf4de355e6beab354297e53e7650df604a7fa'
const databaseEnvironmentName = 'PG17_APP_DATABASE_URL'

async function defaultReadCredentialFile(path) {
  const stat = await lstat(path)
  return { content: await readFile(path, 'utf8'), mode: stat.mode, isFile: stat.isFile() }
}

async function executableVersion(path) {
  try {
    const { stdout, stderr } = await execFileAsync(path, ['--version'], {
      timeout: 10_000,
      maxBuffer: 64 * 1024,
      env: { PATH: process.env.PATH ?? '' },
    })
    return `${stdout}${stderr}`.trim().split(/\r?\n/u).find(Boolean) ?? 'unknown'
  } catch {
    return 'unreadable'
  }
}

async function findExecutable(command) {
  try {
    const { stdout } = await execFileAsync('which', [command], { timeout: 10_000 })
    const path = stdout.trim()
    return path ? { path, version: await executableVersion(path) } : null
  } catch {
    return null
  }
}

async function findPackageRoot(entry) {
  let current = dirname(fileURLToPath(entry))
  while (current !== dirname(current)) {
    try {
      const pkg = JSON.parse(await readFile(join(current, 'package.json'), 'utf8'))
      if (typeof pkg.version === 'string') return { path: current, version: pkg.version }
    } catch {
      // Continue walking until the package root is found.
    }
    current = dirname(current)
  }
  return null
}

async function resolveProductionPackage(packageName, relativeExecutable) {
  try {
    const entry = import.meta.resolve(packageName)
    const root = await findPackageRoot(entry)
    if (!root) return null
    if (!relativeExecutable) return root
    const executablePath = join(root.path, relativeExecutable)
    const stat = await lstat(executablePath)
    if (!stat.isFile()) return null
    return { ...root, executablePath }
  } catch {
    return null
  }
}

async function checkPortAvailable(port) {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => server.close((error) => resolve(!error)))
  })
}

async function checkSourceState() {
  const runGit = async (args) =>
    (await execFileAsync('git', args, { cwd: repositoryRoot, timeout: 10_000 })).stdout.trim()
  const issues = []
  const sha = await runGit(['rev-parse', 'HEAD'])
  if (await runGit(['status', '--porcelain'])) issues.push('git tree is not clean')
  try {
    await execFileAsync('git', ['merge-base', '--is-ancestor', frozenIntegrationSha, sha], {
      cwd: repositoryRoot,
      timeout: 10_000,
    })
  } catch {
    issues.push('HEAD is not a descendant of the frozen integration SHA')
  }
  const node = process.versions.node
  if (Number.parseInt(node.split('.')[0] ?? '', 10) !== 24) issues.push('Node 24 is required')
  const requiredFiles = [
    { path: join(daemonRoot, 'package-lock.json'), remediation: 'npm ci --prefix daemon' },
    {
      path: join(daemonRoot, 'node_modules/typescript/bin/tsc'),
      remediation: 'npm ci --prefix daemon',
    },
    {
      path: join(daemonRoot, 'node_modules/tsc-alias/dist/bin/index.js'),
      remediation: 'npm ci --prefix daemon',
    },
    {
      path: join(repositoryRoot, 'server/package-lock.json'),
      remediation: 'npm ci --prefix server',
    },
    {
      path: join(repositoryRoot, 'server/node_modules/typescript/bin/tsc'),
      remediation: 'npm ci --prefix server',
    },
    {
      path: join(repositoryRoot, 'server/node_modules/@types/node/package.json'),
      remediation: 'npm ci --prefix server',
    },
  ]
  const prerequisites = []
  for (const required of requiredFiles) {
    try {
      const stat = await lstat(required.path)
      if (!stat.isFile()) throw new Error('not a regular file')
      prerequisites.push({ path: required.path, present: true })
    } catch {
      prerequisites.push({ path: required.path, present: false, remediation: required.remediation })
      issues.push(`build prerequisite is missing: ${required.path}; run ${required.remediation}`)
    }
  }
  return { ok: issues.length === 0, sha, node, prerequisites, issues }
}

/** Run the fail-closed host preflight without creating dist, run roots, or product processes. */
export async function runHostPreflight(envFile, overrides = {}) {
  const dependencies = {
    readCredentialFile: defaultReadCredentialFile,
    resolveExecutable: findExecutable,
    resolvePackage: resolveProductionPackage,
    checkDaemonPort: () => checkPortAvailable(9690),
    checkGit: () => findExecutable('git'),
    checkSource: checkSourceState,
    readEnvironmentVariable: (name) => process.env[name],
    ...overrides,
  }
  const issues = []
  const source = await dependencies.checkSource()
  if (!source.ok) {
    issues.push({
      category: 'source',
      required: frozenIntegrationSha,
      remediation: 'restore a clean checkout descended from the frozen integration SHA',
      errors: source.issues,
    })
  }
  const providerEnvironmentNames = [...ACCEPTANCE_SECRET_NAMES, ...ACCEPTANCE_CONFIG_NAMES]
  let credentials = providerEnvironmentNames.map((name) => ({ name, present: false }))
  try {
    const envelope = await dependencies.readCredentialFile(envFile)
    if (!envelope.isFile) throw new Error('Acceptance credential path is not a regular file')
    validateEnvFileMode(envelope.mode)
    const values = parseAcceptanceEnv(envelope.content)
    credentials = providerEnvironmentNames.map((name) => ({
      name,
      present: Boolean(values[name]),
    }))
  } catch (error) {
    issues.push({
      category: 'credentialFile',
      required: envFile,
      remediation: `install -m 600 <authorized-env> ${envFile}`,
      error: error instanceof Error ? error.message : String(error),
    })
  }

  const databasePresent = Boolean(
    dependencies.readEnvironmentVariable(databaseEnvironmentName)?.trim(),
  )
  const database = { name: databaseEnvironmentName, present: databasePresent }
  if (!databasePresent) {
    issues.push({
      category: 'database',
      required: databaseEnvironmentName,
      remediation: `load ${databaseEnvironmentName} from the authorized PostgreSQL environment`,
    })
  }

  const requirements = []
  for (const item of runtimePreflightPlan()) {
    const probe = item.probe
    const resolved =
      probe.kind === 'executable'
        ? await dependencies.resolveExecutable(probe.command)
        : await dependencies.resolvePackage(
            probe.packageName,
            probe.kind === 'packageExecutable' ? probe.relativeExecutable : undefined,
          )
    if (!resolved) {
      const required = probe.kind === 'executable' ? probe.command : probe.packageName
      const issue = {
        category: 'runtime',
        runtimeType: item.runtimeType,
        required,
        searched:
          probe.kind === 'executable' ? (process.env.PATH ?? '') : 'production node_modules',
        remediation: probe.remediation,
      }
      issues.push(issue)
      requirements.push({ runtimeType: item.runtimeType, present: false, required })
    } else {
      requirements.push({
        runtimeType: item.runtimeType,
        present: true,
        path: resolved.executablePath ?? resolved.path,
        version: resolved.version,
      })
    }
  }

  if (!(await dependencies.checkDaemonPort())) {
    issues.push({
      category: 'daemonPort',
      required: '127.0.0.1:9690',
      remediation: 'stop the process currently listening on TCP 9690',
    })
  }
  const git = await dependencies.checkGit()
  if (!git) {
    issues.push({ category: 'git', required: 'git', remediation: 'install git and add it to PATH' })
  }

  return {
    ok: issues.length === 0,
    source,
    credentials,
    database,
    requirements,
    git: git ? { present: true, path: git.path, version: git.version } : { present: false },
    daemonPort: { port: 9690, available: !issues.some((issue) => issue.category === 'daemonPort') },
    issues,
  }
}
