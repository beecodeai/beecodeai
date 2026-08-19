import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const releaseDir = join(import.meta.dirname, '..', 'release')
const scriptPath = join(releaseDir, 'install.sh')
const powershellScriptPath = join(releaseDir, 'install.ps1')

describe('release install.sh contract', () => {
  it('installs the adjacent single-file binary without source build tools', async () => {
    const script = await readFile(scriptPath, 'utf8')
    expect(script).toContain('SOURCE_BINARY="$SCRIPT_DIR/beecodeai"')
    expect(script).not.toMatch(/npm|node_modules|git clone|install-helper/)
  })

  it('does not parse business arguments and forwards all arguments to daemon install', async () => {
    const script = await readFile(scriptPath, 'utf8')
    const powershellScript = await readFile(powershellScriptPath, 'utf8')
    expect(script).toContain(`daemon install "\${ORIGINAL_ARGS[@]}"`)
    expect(powershellScript).toContain('& $Destination daemon install @ForwardedArgs')
    expect(script).not.toMatch(
      /--server-url|--computer-id|ACTION=|uninstall|systemctl|launchctl|config set-computer/,
    )
    expect(powershellScript).not.toMatch(
      /ValidateSet|Uninstall|Update-UserPath|config set-computer/,
    )
    expect(script).not.toMatch(/\bgit\s+clone\b|\bcurl\b|\bwget\b|download release/i)
  })

  it('selects the v6 deployment environment for daemon install', async () => {
    const script = await readFile(scriptPath, 'utf8')
    const powershellScript = await readFile(powershellScriptPath, 'utf8')
    expect(script).not.toContain('BEECODEAI_ENV=prod')
    expect(script).toContain('BEECODEAI_ENV=v6')
    expect(powershellScript).toContain('$env:BEECODEAI_ENV = "v6"')
  })

  it('uses fixed program paths without managing service files or signatures', async () => {
    const script = await readFile(scriptPath, 'utf8')
    expect(script).toContain('/usr/local/bin/beecodeai')
    expect(script).toContain('$HOME/.local/bin/beecodeai')
    expect(script).not.toMatch(/versions|current|ln -s/)
    expect(script).not.toMatch(/service|plist|codesign|stop|restart/i)
  })

  it('snapshots the old Windows executable and task before replacement and restores both on failure', async () => {
    const script = await readFile(powershellScriptPath, 'utf8')
    expect(script).toContain('Export-ScheduledTask')
    expect(script).toContain('Copy-Item -LiteralPath $Destination -Destination $Backup')
    expect(script).toContain('Register-ScheduledTask -TaskName $TaskName -Xml')
    expect(script).toContain('BeeCodeAI install failed and was rolled back')
    expect(script).toContain('$ConfigBackup')
    expect(script).toContain('& $Destination daemon stop')
    expect(script).not.toContain('LastTaskResult')
  })
})
