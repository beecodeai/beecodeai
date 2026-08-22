#!/usr/bin/env bun
import { spawn } from 'node:child_process'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { verifyReleaseArtifact } from '../src/acceptance/release/artifact.ts'
import {
  assertManagedRuntimeType,
  MANAGED_RUNTIME_MANIFEST,
} from '../src/runtime/managed-runtime-manifest.js'
import { runHostPreflight } from './acceptance-source-preflight.mjs'

const daemonRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const repositoryRoot = dirname(daemonRoot)

export function parseReleaseAcceptanceArgs(args) {
  const values = new Map()
  for (const arg of args) {
    const separator = arg.indexOf('=')
    if (separator < 3 || !arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`)
    const name = arg.slice(2, separator)
    if (
      !['manifest', 'target', 'installed-executable', 'acceptance-env-file', 'runtime'].includes(
        name,
      )
    ) {
      throw new Error(`Unknown option: --${name}`)
    }
    if (values.has(name)) throw new Error(`Duplicate option: --${name}`)
    values.set(name, arg.slice(separator + 1))
  }
  for (const name of ['manifest', 'target', 'acceptance-env-file']) {
    if (!values.get(name)) throw new Error(`--${name} is required`)
  }
  if (!values.get('installed-executable') && !values.get('target').startsWith('windows-')) {
    throw new Error('--installed-executable is required for non-Windows targets')
  }
  for (const name of ['manifest', 'acceptance-env-file']) {
    if (!isAbsolute(values.get(name))) throw new Error(`--${name} must be an absolute path`)
  }
  if (values.get('installed-executable') && !isAbsolute(values.get('installed-executable'))) {
    throw new Error('--installed-executable must be an absolute path')
  }
  const runtime = values.get('runtime') || null
  if (runtime) {
    assertManagedRuntimeType(runtime)
    if (values.get('target').startsWith('windows-'))
      throw new Error('--runtime formal acceptance is supported only for Linux targets')
  }
  return {
    manifestPath: values.get('manifest'),
    target: values.get('target'),
    installedExecutable: values.get('installed-executable'),
    envFile: values.get('acceptance-env-file'),
    runtime,
  }
}

function runCommand(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit', shell: false })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`${command} failed (${code === null ? signal : code})`))
    })
  })
}

function parseWindowsControllerCommand() {
  const raw = process.env.BEECODEAI_WINDOWS_ACCEPTANCE_COMMAND
  if (!raw) {
    throw new Error(
      'BEECODEAI_WINDOWS_ACCEPTANCE_COMMAND is required; Windows release acceptance must be driven by the control machine',
    )
  }
  let command
  try {
    command = JSON.parse(raw)
  } catch (error) {
    throw new Error('BEECODEAI_WINDOWS_ACCEPTANCE_COMMAND must be a JSON argv array', {
      cause: error,
    })
  }
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    command.some((value) => typeof value !== 'string' || value.length === 0)
  ) {
    throw new Error('BEECODEAI_WINDOWS_ACCEPTANCE_COMMAND must be a non-empty JSON argv array')
  }
  return command
}

function runWindowsController(request) {
  const [command, ...args] = parseWindowsControllerCommand()
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: repositoryRoot,
      stdio: ['pipe', 'pipe', 'inherit'],
      shell: false,
    })
    let stdout = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code !== 0) {
        reject(new Error(`Windows acceptance controller failed (${code === null ? signal : code})`))
        return
      }
      try {
        const result = JSON.parse(stdout.trim())
        if (result?.ok !== true) throw new Error('invalid success envelope')
        resolve(result)
      } catch (error) {
        reject(new Error('Windows acceptance controller returned invalid JSON', { cause: error }))
      }
    })
    child.stdin.end(`${JSON.stringify(request)}\n`)
  })
}

async function _verifyWindowsUninstall(marker) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$name = 'BeeCodeAI Daemon v6'",
    "if ($null -ne (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue)) { throw 'BeeCodeAI task still exists after uninstall' }",
    "$root = Join-Path $env:LOCALAPPDATA 'BeeCodeAI'",
    "$processes = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.ExecutablePath -and ([IO.Path]::GetFullPath([string]$_.ExecutablePath) -ieq [IO.Path]::GetFullPath((Join-Path $root 'beecodeai.exe')) -or [IO.Path]::GetFullPath([string]$_.ExecutablePath) -ieq [IO.Path]::GetFullPath((Join-Path $root 'beecodeai-desktop.exe'))) })",
    'if ($processes.Count -gt 0) { throw "BeeCodeAI installation processes remain after uninstall: $($processes.ProcessId -join ",")" }',
    "foreach ($path in @('beecodeai.exe', 'beecodeai-desktop.exe', 'uninstall.exe', 'installer-transaction.ps1', '.previous', '.previous.staging', '.previous.old', 'logs')) { if (Test-Path -LiteralPath (Join-Path $root $path)) { throw \"Installed path remains after uninstall: $path\" } }",
    "if (Test-Path -LiteralPath $root) { throw 'BeeCodeAI installation root remains after uninstall' }",
    "if (Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name BeeCodeAI -ErrorAction SilentlyContinue) { throw 'BeeCodeAI Run entry remains after uninstall' }",
    "if (Test-Path -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\BeeCodeAI') { throw 'BeeCodeAI ARP entry remains after uninstall' }",
    "if (Test-Path -LiteralPath (Join-Path ([Environment]::GetFolderPath('Programs')) 'BeeCodeAI.lnk')) { throw 'BeeCodeAI shortcut remains after uninstall' }",
    "if (-not (Test-Path -LiteralPath (Join-Path $env:USERPROFILE '.beecodeai-v6'))) { throw 'BeeCodeAI data directory was removed' }",
    `if ((Get-Content -Raw -LiteralPath (Join-Path $env:USERPROFILE '.beecodeai-v6\${marker.name}')).Trim() -ne '${marker.value}') { throw 'BeeCodeAI data marker was not preserved' }`,
  ].join('\n')
  await runCommand(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    process.cwd(),
  )
}

async function compileAcceptanceRunner() {
  await runCommand('npm', ['run', 'build'], join(repositoryRoot, 'server'))
  await runCommand('npm', ['run', 'build'], daemonRoot)
}

export async function runReleaseAcceptance(args) {
  const options = parseReleaseAcceptanceArgs(args)
  const installedExecutable = options.installedExecutable
  let primaryError
  let result
  try {
    if (options.target.startsWith('windows-')) {
      const manifest = JSON.parse(await Bun.file(options.manifestPath).text())
      const targetRecord = manifest.targets.find((item) => item.target === options.target)
      if (!targetRecord?.setup?.file)
        throw new Error(`Windows Setup is missing for ${options.target}`)
      const setupPath = join(dirname(options.manifestPath), targetRecord.setup.file)
      const artifact = verifyReleaseArtifact({
        ...options,
        installedExecutable: undefined,
        expectedRuntimeManifest: MANAGED_RUNTIME_MANIFEST,
      })
      process.stderr.write(`${JSON.stringify({ phase: 'releaseArtifact', ...artifact })}\n`)
      const sourceEvidence = await runHostPreflight(options.envFile)
      process.stderr.write(`${JSON.stringify({ phase: 'sourcePreflight', ...sourceEvidence })}\n`)
      if (!sourceEvidence.ok) return 2
      return await runWindowsController({
        manifestPath: options.manifestPath,
        setupPath,
        target: options.target,
        buildId: artifact.buildId,
        envFile: options.envFile,
      })
    }
    const artifact = verifyReleaseArtifact({
      ...options,
      installedExecutable,
      installedDesktopExecutable: undefined,
      expectedRuntimeManifest: MANAGED_RUNTIME_MANIFEST,
    })
    process.stderr.write(`${JSON.stringify({ phase: 'releaseArtifact', ...artifact })}\n`)
    const sourceEvidence = await runHostPreflight(options.envFile)
    process.stderr.write(`${JSON.stringify({ phase: 'sourcePreflight', ...sourceEvidence })}\n`)
    if (!sourceEvidence.ok) return 2
    if (!options.target.startsWith('windows-')) await compileAcceptanceRunner()
    process.env.BEECODEAI_ACCEPTANCE_DAEMON_EXECUTABLE = installedExecutable
    const entry = pathToFileURL(
      join(daemonRoot, 'dist/acceptance/production/run-production.js'),
    ).href
    const { runProduction } = await import(`${entry}?release=${Date.now()}`)
    result = await runProduction(
      { diagnosticOnly: false, envFile: options.envFile, runtime: options.runtime },
      sourceEvidence,
    )
  } catch (error) {
    primaryError = error
  }
  if (primaryError !== undefined) throw primaryError
  return result
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === fileURLToPath(pathToFileURL(process.argv[1]))
) {
  const exitCode = await runReleaseAcceptance(process.argv.slice(2))
  await new Promise((resolve) => process.stderr.write('', resolve))
  process.exit(exitCode)
}
