#!/usr/bin/env bun
import { execFileSync, spawn } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseProductionAcceptanceArgs } from '../src/acceptance/production/options.js'
import { runHostPreflight } from './acceptance-source-preflight.mjs'

const daemonRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const repositoryRoot = dirname(daemonRoot)

function runCommand(command, args, cwd, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: 'inherit', shell: false })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`${command} build failed (${code === null ? signal : code})`))
    })
  })
}

function productionBuildId() {
  const timestamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repositoryRoot,
    encoding: 'utf8',
  }).trim()
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`Invalid Git commit ID: ${commit}`)
  return `${timestamp}-${commit.slice(0, 12)}`
}

async function cleanProductionBuild() {
  const serverRoot = join(repositoryRoot, 'server')
  await rm(join(serverRoot, 'dist'), { recursive: true, force: true })
  await rm(join(daemonRoot, 'dist'), { recursive: true, force: true })
  await runCommand('npm', ['run', 'build'], serverRoot)
  await runCommand('npm', ['run', 'build'], daemonRoot)
  await runCommand(
    'npm',
    ['run', 'build:production', '--', '--output', 'dist/production'],
    daemonRoot,
    { ...process.env, BEECODEAI_BUILD_ID: productionBuildId() },
  )
}

async function launchCompiled(options, sourceEvidence) {
  const entry = pathToFileURL(join(daemonRoot, 'dist/acceptance/production/run-production.js')).href
  const { runProduction } = await import(`${entry}?build=${Date.now()}`)
  return runProduction(options, sourceEvidence)
}

function parseArgs(args) {
  const runnerArgs = [...args]
  const diagnosticIndex = runnerArgs.indexOf('--diagnostic')
  const diagnostic = diagnosticIndex >= 0
  if (diagnostic) runnerArgs.splice(diagnosticIndex, 1)
  return parseProductionAcceptanceArgs(runnerArgs, { diagnostic })
}

export async function runBootstrap(
  args,
  {
    sourcePreflight = (envFile) => runHostPreflight(envFile),
    cleanBuild = cleanProductionBuild,
    launchCompiled: launch = launchCompiled,
    writeReport = (report) => process.stderr.write(`${JSON.stringify(report)}\n`),
  } = {},
) {
  const options = parseArgs(args)
  const sourceEvidence = await sourcePreflight(options.envFile)
  writeReport({ phase: 'sourcePreflight', ...sourceEvidence })
  if (!sourceEvidence.ok) return 2
  await cleanBuild()
  return launch(options, sourceEvidence)
}

export async function runProductionAcceptanceCli(
  args,
  {
    run = runBootstrap,
    flushStderr = () => new Promise((resolve) => process.stderr.write('', resolve)),
    exit = (code) => process.exit(code),
  } = {},
) {
  const exitCode = await run(args)
  await flushStderr()
  exit(exitCode)
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === fileURLToPath(pathToFileURL(process.argv[1]))
) {
  await runProductionAcceptanceCli(process.argv.slice(2))
}
