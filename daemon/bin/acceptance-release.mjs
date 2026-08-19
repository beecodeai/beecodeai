#!/usr/bin/env bun
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { verifyReleaseArtifact } from '../src/acceptance/release/artifact.ts'
import { MANAGED_RUNTIME_MANIFEST } from '../src/runtime/managed-runtime-manifest.js'
import { runHostPreflight } from './acceptance-source-preflight.mjs'

const daemonRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const repositoryRoot = dirname(daemonRoot)

export function parseReleaseAcceptanceArgs(args) {
  const values = new Map()
  for (const arg of args) {
    const separator = arg.indexOf('=')
    if (separator < 3 || !arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`)
    const name = arg.slice(2, separator)
    if (!['manifest', 'target', 'installed-executable', 'acceptance-env-file'].includes(name)) {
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
  return {
    manifestPath: values.get('manifest'),
    target: values.get('target'),
    installedExecutable: values.get('installed-executable'),
    envFile: values.get('acceptance-env-file'),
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

async function verifyWindowsScheduledTask() {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$name = 'BeeCodeAI Daemon v6'",
    '$task = Get-ScheduledTask -TaskName $name -ErrorAction Stop',
    "if ([string]::IsNullOrWhiteSpace([string]$task.Principal.UserId)) { throw 'BeeCodeAI task principal is missing' }",
    "if ([string]$task.Actions[0].Execute -notlike '*beecodeai-desktop.exe') { throw 'BeeCodeAI task does not use the native desktop host' }",
  ].join('\n')
  await runCommand(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    process.cwd(),
  )
}

async function verifyWindowsUninstall(marker) {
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

async function prepareWindowsDataMarker() {
  const marker = { name: `.acceptance-marker-${randomUUID()}.txt`, value: randomUUID() }
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$data = Join-Path $env:USERPROFILE '.beecodeai-v6'",
    `New-Item -ItemType Directory -Force -Path $data | Out-Null; Set-Content -LiteralPath (Join-Path $data '${marker.name}') -Value '${marker.value}' -NoNewline`,
  ].join('\n')
  await runCommand(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    process.cwd(),
  )
  return marker
}

async function compileAcceptanceRunner() {
  await runCommand('npm', ['run', 'build'], join(repositoryRoot, 'server'))
  await runCommand('npm', ['run', 'build'], daemonRoot)
}

export async function runReleaseAcceptance(args) {
  const options = parseReleaseAcceptanceArgs(args)
  let installedExecutable = options.installedExecutable
  let installedDesktopExecutable
  let setupPath
  let windowsDataMarker
  let setupSucceeded = false
  let markerCreated = false
  let primaryError
  let result
  try {
    if (options.target.startsWith('windows-')) {
      const localAppData = process.env.LOCALAPPDATA
      if (!localAppData) throw new Error('LOCALAPPDATA is required for Windows acceptance')
      installedExecutable = join(localAppData, 'BeeCodeAI', 'beecodeai.exe')
      installedDesktopExecutable = join(localAppData, 'BeeCodeAI', 'beecodeai-desktop.exe')
      const manifest = JSON.parse(await Bun.file(options.manifestPath).text())
      setupPath = join(
        dirname(options.manifestPath),
        manifest.targets.find((item) => item.target === options.target).setup.file,
      )
      await runCommand(setupPath, ['/S'], dirname(setupPath))
      setupSucceeded = true
      windowsDataMarker = await prepareWindowsDataMarker()
      markerCreated = true
      await verifyWindowsScheduledTask()
    }
    const artifact = verifyReleaseArtifact({
      ...options,
      installedExecutable,
      installedDesktopExecutable,
      expectedRuntimeManifest: MANAGED_RUNTIME_MANIFEST,
    })
    process.stderr.write(`${JSON.stringify({ phase: 'releaseArtifact', ...artifact })}\n`)
    const sourceEvidence = await runHostPreflight(options.envFile)
    process.stderr.write(`${JSON.stringify({ phase: 'sourcePreflight', ...sourceEvidence })}\n`)
    if (!sourceEvidence.ok) return 2
    if (!options.target.startsWith('windows-')) await compileAcceptanceRunner()
    process.env.BEECODEAI_ACCEPTANCE_DAEMON_EXECUTABLE = installedExecutable
    if (options.target.startsWith('windows-')) {
      process.env.BEECODEAI_ACCEPTANCE_WINDOWS_TASK = '1'
    }
    const entry = pathToFileURL(join(daemonRoot, 'dist/acceptance/production/run-production.js')).href
    const { runProduction } = await import(`${entry}?release=${Date.now()}`)
    result = await runProduction(
      { diagnosticOnly: false, envFile: options.envFile, runtime: null },
      sourceEvidence,
    )
  } catch (error) {
    primaryError = error
  } finally {
    const cleanupErrors = []
    try {
      if (setupSucceeded && setupPath) {
        const uninstaller = join(dirname(installedExecutable), 'uninstall.exe')
        await runCommand(uninstaller, ['/S'], dirname(uninstaller))
        if (markerCreated) await verifyWindowsUninstall(windowsDataMarker)
      }
    } catch (error) {
      cleanupErrors.push(error)
    } finally {
      if (markerCreated && windowsDataMarker) {
        const cleanup = [
          "$ErrorActionPreference = 'Stop'",
          "$data = Join-Path $env:USERPROFILE '.beecodeai-v6'",
          `Remove-Item -LiteralPath (Join-Path $data '${windowsDataMarker.name}') -Force -ErrorAction Stop`,
        ].join('\n')
        try {
          await runCommand(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cleanup],
            process.cwd(),
          )
        } catch (error) {
          cleanupErrors.push(error)
        }
      }
    }
    if (cleanupErrors.length > 0) {
      throw primaryError === undefined
        ? new AggregateError(cleanupErrors, 'Windows acceptance cleanup failed')
        : new AggregateError([primaryError, ...cleanupErrors], 'Windows acceptance failed and cleanup failed')
    }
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
