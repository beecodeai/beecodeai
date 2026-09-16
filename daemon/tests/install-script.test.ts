import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

const releaseDir = join(import.meta.dirname, '..', 'release')
const scriptPath = join(releaseDir, 'install.sh')
const execFileAsync = promisify(execFile)

async function writeSandboxedInstaller(
  root: string,
): Promise<{ installer: string; calls: string }> {
  const release = join(root, 'release')
  const calls = join(root, 'calls')
  let script = await readFile(scriptPath, 'utf8')
  // 跳过 sudo 重入，直接走到 root 分支，观察传给发布二进制的参数。
  script = script.replaceAll(`if [[ \${EUID} -ne 0 ]]; then`, 'if false; then')
  await mkdir(release, { recursive: true })
  const installer = join(release, 'install.sh')
  await writeFile(installer, script)
  await writeFile(
    join(release, 'beecodeai'),
    `#!/bin/sh\nprintf '%s %s\\n' 'v' "$*" >> '${calls}'\n`,
  )
  await Promise.all([chmod(installer, 0o755), chmod(join(release, 'beecodeai'), 0o755)])
  return { installer, calls }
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

  it('re-enters installation through sudo without preserving custom data roots', async () => {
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

  it('clears BEECODEAI overrides and delegates deployment identity to daemon install', async () => {
    const script = await readFile(scriptPath, 'utf8')
    expect(script).toContain('env -u BEECODEAI_ENV -u BEECODEAI_PORT -u BEECODEAI_DIR')
    expect(script).not.toContain('BEECODEAI_ENV=v6')
    // 落点/服务定义不再由安装脚本掌握（部署自包含）。
    expect(script).not.toMatch(/\/usr\/local\/bin|\/usr\/local\/libexec/)
    expect(script).not.toMatch(/\bln -s\b|codesign|install-owner/)
  })

  it('forwards --deployment/--port to daemon install unchanged', async () => {
    const root = await mkdtemp(join(tmpdir(), 'beecodeai-install-deploy-'))
    try {
      const { installer, calls } = await writeSandboxedInstaller(root)
      await execFileAsync('bash', [
        installer,
        '--deployment',
        'v6-test1',
        '--port',
        '9701',
        '--config',
        'opaque',
      ])
      expect((await readFile(calls, 'utf8')).trim()).toBe(
        'v daemon install --deployment v6-test1 --port 9701 --config opaque',
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
