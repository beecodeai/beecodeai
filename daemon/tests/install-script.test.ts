import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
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
    expect(script).not.toMatch(
      /--server-url|--computer-id|ACTION=|uninstall|systemctl|config set-computer/,
    )
    expect(script).not.toMatch(/\bgit\s+clone\b|\bcurl\b|\bwget\b|download release/i)
  })

  it('forwards an empty argument list without nounset failure on Bash 3.2', async () => {
    const script = await readFile(scriptPath, 'utf8')
    expect(script).not.toMatch(/ORIGINAL_ARGS|\$\{ORIGINAL_ARGS\[@\]\}/)
    expect(script).toContain('exec sudo -- "$0" "$@"')
    expect(script).toContain('daemon install "$@"')
  })

  it('re-enters macOS installation through sudo and preserves an explicit data root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'beecodeai-install-script-'))
    const bin = join(root, 'bin')
    const release = join(root, 'release')
    const record = join(root, 'sudo-args')
    try {
      await Promise.all([mkdir(bin), mkdir(release)])
      await Bun.write(join(release, 'install.sh'), await readFile(scriptPath))
      await Bun.write(join(release, 'beecodeai'), '')
      await Bun.write(join(bin, 'uname'), '#!/bin/sh\necho Darwin\n')
      await Bun.write(join(bin, 'sudo'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${record}"\n`)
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
        '--preserve-env=BEECODEAI_DIR',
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

  it('creates the system libexec parent before allocating rollback storage', async () => {
    const script = await readFile(scriptPath, 'utf8')
    const createParent = script.indexOf('mkdir -p "$(dirname -- "$CANONICAL_DIR")"')
    const createBackup = script.indexOf(
      'BACKUP_DIR=$(mktemp -d /usr/local/libexec/.beecodeai-v6-install.XXXXXX)',
    )

    expect(createParent).toBeGreaterThan(-1)
    expect(createBackup).toBeGreaterThan(createParent)
    expect(script).toContain('[[ -d $CANONICAL_DIR && ! -L $CANONICAL_DIR ]]')
    expect(script).toContain('stat -f \'%u\' "$CANONICAL_DIR"')
  })

  it('restores the pre-install launchd job state after outer transaction failure', async () => {
    const script = await readFile(scriptPath, 'utf8')
    expect(script).toContain('SYSTEM_WAS_ACTIVE=0')
    expect(script).toContain('LEGACY_WAS_ACTIVE=0')
    expect(script).toContain('launchctl bootout "gui/$INSTALL_UID" "$LEGACY_PLIST"')
    expect(script).toContain('launchctl bootstrap system "$SYSTEM_PLIST"')
    expect(script).toContain('launchctl bootstrap "gui/$INSTALL_UID" "$LEGACY_PLIST"')
  })

  it('does not restart the previous job when configuration restoration fails', async () => {
    const script = await readFile(scriptPath, 'utf8')
    const snapshotConfiguration = script.indexOf('snapshot_path "$CONFIG_PATH" config')
    const restoreConfiguration = script.indexOf('restore_config || {')
    const guardedSystemRestart = script.indexOf(
      'if [[ $rollback_ready -eq 1 && $SYSTEM_WAS_ACTIVE -eq 1 ]]',
    )
    const guardedLegacyRestart = script.indexOf(
      'elif [[ $rollback_ready -eq 1 && $LEGACY_WAS_ACTIVE -eq 1 ]]',
    )

    expect(snapshotConfiguration).toBeGreaterThan(-1)
    expect(restoreConfiguration).toBeGreaterThan(-1)
    expect(script.slice(restoreConfiguration, guardedSystemRestart)).toContain('rollback_ready=0')
    expect(guardedSystemRestart).toBeGreaterThan(restoreConfiguration)
    expect(guardedLegacyRestart).toBeGreaterThan(guardedSystemRestart)
  })

  it('does not roll back from an incomplete pre-install snapshot', async () => {
    const script = await readFile(scriptPath, 'utf8')
    const rollbackDisarmed = script.indexOf('ROLLBACK_ARMED=0')
    const snapshotConfiguration = script.indexOf('snapshot_path "$CONFIG_PATH" config')
    const rollbackArmed = script.indexOf('ROLLBACK_ARMED=1')
    const replaceBinary = script.indexOf('install -o root -g wheel -m 0755')

    expect(rollbackDisarmed).toBeGreaterThan(-1)
    expect(snapshotConfiguration).toBeGreaterThan(rollbackDisarmed)
    expect(rollbackArmed).toBeGreaterThan(snapshotConfiguration)
    expect(replaceBinary).toBeGreaterThan(rollbackArmed)
    expect(script).toContain('[[ $COMMITTED -eq 0 && $ROLLBACK_ARMED -eq 1 ]]')
  })

  it('only replaces a legacy CLI backed by the expected LaunchAgent definition', async () => {
    const script = await readFile(scriptPath, 'utf8')
    expect(script).toContain('Print :Label\' "$LEGACY_PLIST"')
    expect(script).toContain('Print :ProgramArguments:0\' "$LEGACY_PLIST"')
    expect(script).toContain('legacy plist does not belong to BeeCodeAI')
    expect(script).toContain('legacy plist does not launch the managed CLI path')
  })
})
