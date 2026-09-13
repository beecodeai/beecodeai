import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

const releaseDir = join(import.meta.dirname, '..', 'release')
const scriptPath = join(releaseDir, 'install.sh')
const execFileAsync = promisify(execFile)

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
    expect(script).not.toMatch(/--server-url|--computer-id|ACTION=|systemctl|config set-computer/)
    expect(script).not.toMatch(/\bgit\s+clone\b|\bcurl\b|\bwget\b|download release/i)
  })

  it('forwards an empty argument list without nounset failure on Bash 3.2', async () => {
    const script = await readFile(scriptPath, 'utf8')
    expect(script).not.toMatch(/ORIGINAL_ARGS|\$\{ORIGINAL_ARGS\[@\]\}/)
    expect(script).toContain('exec sudo -- "$0" "$@"')
    expect(script).toContain('daemon install "$@"')
  })

  it('re-enters macOS installation through sudo without preserving custom data roots', async () => {
    const root = await mkdtemp(join(tmpdir(), 'beecodeai-install-script-'))
    const bin = join(root, 'bin')
    const release = join(root, 'release')
    const record = join(root, 'sudo-args')
    try {
      await Promise.all([mkdir(bin), mkdir(release)])
      await writeFile(join(release, 'install.sh'), await readFile(scriptPath))
      await writeFile(join(release, 'beecodeai'), '')
      await writeFile(join(bin, 'uname'), '#!/bin/sh\necho Darwin\n')
      await writeFile(join(bin, 'sudo'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${record}"\n`)
      await Promise.all([
        chmod(join(release, 'install.sh'), 0o755),
        chmod(join(bin, 'uname'), 0o755),
        chmod(join(bin, 'sudo'), 0o755),
      ])

      await execFileAsync('bash', [join(release, 'install.sh'), '--config', 'opaque'], {
        env: {
          PATH: `${bin}:/usr/bin:/bin`,
          HOME: '/Users/alice',
          BEECODEAI_DIR: '/Users/alice/custom-data',
        },
      })

      expect((await readFile(record, 'utf8')).split('\n').filter(Boolean)).toEqual([
        '--',
        join(release, 'install.sh'),
        '--config',
        'opaque',
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('selects the v6 deployment environment for daemon install', async () => {
    const script = await readFile(scriptPath, 'utf8')
    expect(script).not.toContain('BEECODEAI_ENV=prod')
    expect(script).toContain('BEECODEAI_ENV=v6')
  })

  it('uses a root-owned macOS canonical path and stable CLI links', async () => {
    const script = await readFile(scriptPath, 'utf8')
    expect(script).toContain('/usr/local/bin/beecodeai')
    expect(script).toContain('CANONICAL_DIR=/usr/local/libexec/beecodeai-v6')
    expect(script).toContain('DESTINATION="$CANONICAL_DIR/beecodeai"')
    expect(script).toContain('install-owner')
    expect(script).toContain('codesign')
    expect(script).not.toMatch(/versions|current/)
    expect(script).toContain('ln -s')
  })

  it('uses the fixed system libexec destination', async () => {
    const script = await readFile(scriptPath, 'utf8')
    expect(script).toContain('mkdir -p "$CANONICAL_DIR"')
    expect(script).toContain('install -o root -g wheel -m 0755 "$SOURCE_BINARY" "$DESTINATION"')
  })

  it('rejects legacy migration and does not retain compatibility links', async () => {
    const script = await readFile(scriptPath, 'utf8')
    expect(script).toContain('existing macOS installation detected')
    expect(script).toContain('LEGACY_PLIST=')
    expect(script).not.toContain('ln -s "$SYSTEM_CLI" "$LEGACY_CLI"')
    expect(script).not.toContain('BEECODEAI_DIR')
  })
})
