import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

const releaseDir = join(import.meta.dirname, '..', 'release')
const scriptPath = join(releaseDir, 'install.sh')
const execFileAsync = promisify(execFile)

async function writeSandboxedMacOSInstaller(root: string): Promise<string> {
  const release = join(root, 'release')
  const canonical = join(root, 'usr-local-libexec')
  const cli = join(root, 'usr-local-bin', 'beecodeai')
  const plist = join(root, 'Library', 'LaunchDaemons', 'com.beecodeai.daemon.v6.plist')
  const home = join(root, 'Users', 'alice')
  let script = await readFile(scriptPath, 'utf8')
  script = script
    .replaceAll(`if [[ \${EUID} -ne 0 ]]; then`, 'if false; then')
    .replace('CANONICAL_DIR=/usr/local/libexec/beecodeai-v6', `CANONICAL_DIR=${canonical}`)
    .replace('SYSTEM_CLI=/usr/local/bin/beecodeai', `SYSTEM_CLI=${cli}`)
    .replace(
      'SYSTEM_PLIST=/Library/LaunchDaemons/com.beecodeai.daemon.v6.plist',
      `SYSTEM_PLIST=${plist}`,
    )
    .replace(
      'INSTALL_HOME=$(/usr/bin/dscl . -read "/Users/$SUDO_USER" NFSHomeDirectory | /usr/bin/sed -n \'s/^NFSHomeDirectory:[[:space:]]*//p\')',
      `INSTALL_HOME=${home}`,
    )
    .replace('INSTALL_UID=$(/usr/bin/id -u "$SUDO_USER")', 'INSTALL_UID=501')
    .replaceAll('install -o root -g wheel -m 0755', 'install -m 0755')
    .replaceAll('install -o root -g wheel -m 0644', 'install -m 0644')
    .replace('chown root:wheel "$OWNER_FILE"', ':')
    .replaceAll('codesign --force --sign - "$DESTINATION"', ':')
    .replaceAll('codesign --verify --verbose=2 "$DESTINATION"', ':')
  await Promise.all([mkdir(release, { recursive: true }), mkdir(join(root, 'usr-local-bin'))])
  const installer = join(release, 'install.sh')
  await writeFile(installer, script)
  await chmod(installer, 0o755)
  return installer
}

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

  it('supports an unconfigured install followed by a configured reinstall', async () => {
    const root = await mkdtemp(join(tmpdir(), 'beecodeai-macos-reinstall-'))
    const bin = join(root, 'bin')
    const calls = join(root, 'calls')
    try {
      const installer = await writeSandboxedMacOSInstaller(root)
      const source = join(root, 'release', 'beecodeai')
      await mkdir(bin)
      await writeFile(join(bin, 'uname'), '#!/bin/sh\necho Darwin\n')
      await writeFile(join(bin, 'launchctl'), '#!/bin/sh\nexit 1\n')
      await Promise.all([chmod(join(bin, 'uname'), 0o755), chmod(join(bin, 'launchctl'), 0o755)])
      const writeBinary = async (version: string) => {
        await writeFile(source, `#!/bin/sh\nprintf '%s %s\\n' '${version}' "$*" >> '${calls}'\n`)
        await chmod(source, 0o755)
      }
      const env = { PATH: `${bin}:/usr/bin:/bin`, SUDO_USER: 'alice' }

      await writeBinary('v1')
      await execFileAsync('bash', [installer], { env })
      await writeBinary('v2')
      await execFileAsync('bash', [installer, '--config', 'opaque'], { env })
      const configPath = join(root, 'Users', 'alice', '.beecodeai-v6', 'daemon-config.json')
      const configBytes = '{"computerId":248727}\n'
      await mkdir(join(root, 'Users', 'alice', '.beecodeai-v6'), { recursive: true })
      await writeFile(configPath, configBytes)
      await writeBinary('v3')
      await execFileAsync('bash', [installer], { env })

      expect(await readFile(calls, 'utf8')).toBe(
        'v1 daemon install\nv2 daemon install --config opaque\nv3 daemon install\n',
      )
      expect(await readFile(configPath, 'utf8')).toBe(configBytes)
      expect(await readFile(join(root, 'usr-local-libexec', 'beecodeai'), 'utf8')).toContain("'v3'")
      expect(await readlink(join(root, 'usr-local-bin', 'beecodeai'))).toBe(
        join(root, 'usr-local-libexec', 'beecodeai'),
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
