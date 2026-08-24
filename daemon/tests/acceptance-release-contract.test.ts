import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { parseReleaseAcceptanceArgs } from '../bin/acceptance-release.mjs'

const sourcePath = new URL('../bin/acceptance-release.mjs', import.meta.url)
const transactionPath = new URL(
  '../desktop/src-tauri/windows/installer-transaction.ps1',
  import.meta.url,
)
const installerPath = new URL('../desktop/src-tauri/windows/installer.nsi', import.meta.url)
const nativeHostPath = new URL('../desktop/src-tauri/src/windows_host.rs', import.meta.url)

describe('Windows release lifecycle contracts', () => {
  it('does not swallow a failed uninstall in release acceptance', async () => {
    const source = await readFile(sourcePath, 'utf8')
    expect(source).not.toMatch(
      /runCommand\(uninstaller, \['\/S'\], dirname\(uninstaller\)\)\.catch\(\(\) => undefined\)/u,
    )
    expect(source).toContain('runWindowsController')
    expect(source).toContain('uninstall')
  })

  it('snapshots and restores the complete per-user installation state', async () => {
    const source = await readFile(transactionPath, 'utf8')
    for (const name of [
      'uninstall.exe',
      'shortcut.lnk',
      'registry-state.json',
      'installer-transaction.ps1',
      'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
    ]) {
      expect(source).toContain(name)
    }
    expect(source).toContain('complete.marker')
    expect(source).toContain('Restore-InstallationState')
    expect(source).toContain('Wait-DesktopStopped')
    expect(source).toContain('Get-InstallationProcesses')
    expect(source).toContain("'uninstall'")
    expect(source).toContain('Get-Content -Raw -LiteralPath $desktopState')
  })

  it('allows the launch phase used by the successful setup transaction', async () => {
    const source = await readFile(transactionPath, 'utf8')
    expect(source).toMatch(/ValidateSet\([^)]*'launch'/u)
    expect(source).toContain('installation-state.txt')
    expect(source).toContain('Start-Process -FilePath $desktop -WorkingDirectory $Root')
    expect(source).toContain('Start-ScheduledTask -TaskName $TaskName')
  })

  it('does not overwrite PowerShell automatic variables during process enumeration', async () => {
    const source = await readFile(transactionPath, 'utf8')
    expect(source).toContain('$currentPid = $queue.Dequeue()')
    expect(source).not.toMatch(/\$pid\s*=\s*\$queue\.Dequeue\(\)/u)
  })

  it('tolerates a desktop process exiting between enumeration and taskkill', async () => {
    const source = await readFile(transactionPath, 'utf8')
    expect(source).toContain("$ErrorActionPreference = 'Continue'")
    expect(source).toContain('$taskkillExitCode = $LASTEXITCODE')
    expect(source).toContain('$ErrorActionPreference = $previousErrorActionPreference')
    expect(source).toContain('if ($taskkillExitCode -ne 0)')
  })

  it('suppresses console windows for daemon and worker host children', async () => {
    const source = await readFile(nativeHostPath, 'utf8')
    expect(source).toContain('CREATE_NO_WINDOW')
    expect(source).toMatch(/CREATE_NO_WINDOW\s*\|\s*CREATE_SUSPENDED/u)
  })

  it('keeps cleanup outside the rollback-triggering install phases', async () => {
    const source = await readFile(installerPath, 'utf8')
    expect(source).not.toContain('Push "cleanup"')
  })

  it('balances RunTransaction registers and its argument stack', async () => {
    const source = await readFile(installerPath, 'utf8')
    expect(source).toContain('Push $1')
    expect(source).toContain('Push $2')
    expect(source).toContain('Push $3')
    expect(source).toMatch(/Pop \$3[\s\S]*Pop \$2[\s\S]*Pop \$1[\s\S]*Pop \$0/u)
  })

  it('checks process-tree shutdown before deleting the uninstall entrypoint', async () => {
    const source = await readFile(transactionPath, 'utf8')
    const installer = await readFile(installerPath, 'utf8')
    expect(source).toContain('Get-InstallationProcesses')
    expect(installer.indexOf('IfErrors 0 files_deleted')).toBeGreaterThan(-1)
    expect(installer.indexOf('files_deleted:')).toBeGreaterThan(-1)
    expect(installer.indexOf('files_deleted:')).toBeLessThan(installer.indexOf('DeleteRegKey HKCU'))
    expect(installer.indexOf('Delete "$INSTDIR\\installer-transaction.ps1"')).toBeGreaterThan(
      installer.indexOf('files_deleted:'),
    )
  })

  it('cleans committed snapshots only after the transaction can no longer roll back', async () => {
    const source = await readFile(installerPath, 'utf8')
    expect(source).toContain('Function RunCommittedCleanup')
    expect(source).toContain('Phase cleanup')
    expect(source).toContain('post-commit cleanup failed')
    expect(source.indexOf('Call RunCommittedCleanup')).toBeGreaterThan(
      source.indexOf('Call RunTransaction'),
    )
  })

  it('keeps the original install failure visible when rollback also fails', async () => {
    const source = await readFile(installerPath, 'utf8')
    expect(source).toContain('original install failure')
    expect(source).toContain('rollback failure')
  })

  it('fails closed on NSIS file, registry, shortcut, and WebView2 operations', async () => {
    const source = await readFile(installerPath, 'utf8')
    expect(source).toContain('Function CheckWebView2')
    expect(source).toContain('Call CheckWebView2')
    expect(source).toContain('File write failed')
    expect(source).toContain('WriteUninstaller failed')
    expect(source).toContain('WriteRegStr failed')
    expect(source).toContain('CreateShortCut failed')
  })

  it('does not roll back before the current snapshot is committed', async () => {
    const source = await readFile(installerPath, 'utf8')
    expect(source).toContain('Var snapshotReady')
    expect(source).toContain('StrCpy $snapshotReady 1')
    expect(source).toContain('$snapshotReady == 1')
  })

  it('lets Windows acceptance derive installed paths after Setup installation', () => {
    expect(() =>
      parseReleaseAcceptanceArgs([
        '--manifest=/workspace/manifest.json',
        '--target=windows-x64',
        '--acceptance-env-file=/workspace/acceptance.env',
      ]),
    ).not.toThrow()
  })

  it('accepts one canonical Runtime for prioritized formal Linux acceptance', () => {
    expect(
      parseReleaseAcceptanceArgs([
        '--manifest=/workspace/manifest.json',
        '--target=linux-x64',
        '--installed-executable=/installed/beecodeai',
        '--acceptance-env-file=/workspace/acceptance.env',
        '--runtime=goose',
      ]),
    ).toMatchObject({ runtime: 'goose' })
    expect(() =>
      parseReleaseAcceptanceArgs([
        '--manifest=/workspace/manifest.json',
        '--target=linux-x64',
        '--installed-executable=/installed/beecodeai',
        '--acceptance-env-file=/workspace/acceptance.env',
        '--runtime=future',
      ]),
    ).toThrow(/Unsupported managed runtime type/)
    expect(() =>
      parseReleaseAcceptanceArgs([
        '--manifest=/workspace/manifest.json',
        '--target=windows-x64',
        '--acceptance-env-file=/workspace/acceptance.env',
        '--runtime=goose',
      ]),
    ).toThrow(/Linux targets/)
  })

  it('delegates Windows installation and lifecycle evidence to an external controller', async () => {
    const source = await readFile(sourcePath, 'utf8')
    expect(source).toContain('BEECODEAI_WINDOWS_ACCEPTANCE_COMMAND')
    expect(source).toContain('runWindowsController')
    expect(source).toContain('setupPath')
    expect(source).not.toMatch(/process\.env\.LOCALAPPDATA/u)
    expect(source).not.toMatch(/BEECODEAI_ACCEPTANCE_WINDOWS_TASK/u)
  })
})
