import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const releaseDir = join(import.meta.dirname, '..', 'release')
const scriptPath = join(releaseDir, 'install.sh')

describe('release install.sh contract', () => {
  it('installs the adjacent single-file binary without source build tools', async () => {
    const script = await readFile(scriptPath, 'utf8')
    expect(script).toContain('SOURCE_BINARY="$SCRIPT_DIR/beecodeai"')
    expect(script).not.toMatch(/npm|node_modules|git clone|install-helper/)
  })

  it('does not parse business arguments and forwards all arguments to daemon install', async () => {
    const script = await readFile(scriptPath, 'utf8')
    expect(script).toContain('daemon install "$@"')
    expect(script).not.toContain('ORIGINAL_ARGS=')
    expect(script).not.toMatch(
      /--server-url|--computer-id|ACTION=|uninstall|systemctl|launchctl|config set-computer/,
    )
    expect(script).not.toMatch(/\bgit\s+clone\b|\bcurl\b|\bwget\b|download release/i)
  })

  it('forwards an empty argument list without nounset failure on Bash 3.2', async () => {
    const script = await readFile(scriptPath, 'utf8')
    expect(script).not.toMatch(/ORIGINAL_ARGS|\$\{ORIGINAL_ARGS\[@\]\}/)
    expect(script).toContain('exec sudo -- "$0" "$@"')
    expect(script).toContain('daemon install "$@"')
  })

  it('selects the v6 deployment environment for daemon install', async () => {
    const script = await readFile(scriptPath, 'utf8')
    expect(script).not.toContain('BEECODEAI_ENV=prod')
    expect(script).toContain('BEECODEAI_ENV=v6')
  })

  it('uses fixed program paths without managing service files or signatures', async () => {
    const script = await readFile(scriptPath, 'utf8')
    expect(script).toContain('/usr/local/bin/beecodeai')
    expect(script).toContain('$HOME/.local/bin/beecodeai')
    expect(script).not.toMatch(/versions|current|ln -s/)
    expect(script).not.toMatch(/service|plist|codesign|stop|restart/i)
  })
})
