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

  it('only accepts server-url and computer-id and does not clone or download', async () => {
    const script = await readFile(scriptPath, 'utf8')
    expect(script).toContain('--server-url')
    expect(script).toContain('--computer-id')
    expect(script).not.toMatch(/--listen-port|--data-dir|--advertise-endpoint|BEECODEAI_DIR/)
    expect(script).not.toMatch(/\bgit\s+clone\b|\bcurl\b|\bwget\b|download release/i)
  })

  it('configures the same v6 data environment used by the installed service', async () => {
    const script = await readFile(scriptPath, 'utf8')
    const powershellScript = await readFile(powershellScriptPath, 'utf8')
    expect(script).not.toContain('BEECODEAI_ENV=prod')
    expect(script.match(/BEECODEAI_ENV=v6/g)).toHaveLength(4)
    expect(powershellScript).toContain('$env:BEECODEAI_ENV = \"v6\"')
  })

  it('uses the fixed service and program paths without versions or links', async () => {
    const script = await readFile(scriptPath, 'utf8')
    expect(script).toContain('/etc/systemd/system/beecodeai-daemon-v6.service')
    expect(script).toContain('/usr/local/bin/beecodeai')
    expect(script).toContain('$HOME/.local/bin/beecodeai')
    expect(script).toContain('com.beecodeai.daemon.v6.plist')
    expect(script).not.toMatch(/versions|current|ln -s/)
    expect(script).toContain('codesign --force --sign - \"$DESTINATION\"')
    expect(script).toContain('codesign --verify --verbose=2 \"$DESTINATION\"')
  })
})
