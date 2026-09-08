import { chmod, lstat, mkdtemp, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assertInstallPreflight,
  parseComputerConfig,
  parseDaemonInstallConfig,
  prepareComputerConfigWrite,
  shouldSyncConfigDirectory,
  writeComputerConfigAtomic,
} from '../install-support/config-contract.mjs'

const identity = {
  computerId: 248727,
  serverUrl: 'https://server.example.com',
  computerToken: '248727.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
}
const installConfig = {
  computerId: identity.computerId,
  serverUrl: identity.serverUrl,
  enrollmentCode: 'AB7KM3Q9X2P4',
}

describe('dependency-free install config contract', () => {
  it('skips unsupported directory fsync on Windows', () => {
    expect(shouldSyncConfigDirectory('win32')).toBe(false)
    expect(shouldSyncConfigDirectory('linux')).toBe(true)
    expect(shouldSyncConfigDirectory('darwin')).toBe(true)
  })

  it('strictly canonicalizes the final Computer config', () => {
    expect(parseComputerConfig({ ...identity, serverUrl: 'https://server.example.com/' })).toEqual(
      identity,
    )
    expect(() => parseComputerConfig({ ...identity, listenPort: 9690 })).toThrow(/unknown field/)
    expect(() =>
      parseComputerConfig({ ...identity, serverUrl: 'https://server.example.com/path' }),
    ).toThrow(/HTTP\(S\) origin/)
    expect(() => parseComputerConfig({ ...identity, computerId: 0 })).toThrow(/computerId/)
  })

  it('decodes the canonical daemon install config string', () => {
    const payload = Buffer.from(JSON.stringify(installConfig)).toString('base64url')
    expect(parseDaemonInstallConfig(`beecodeai_${payload}`)).toEqual(installConfig)
  })

  it.each([
    'other_abc',
    'beecodeai_',
    'beecodeai_abc=',
    'beecodeai_abc+',
    `beecodeai_${Buffer.from('{bad json').toString('base64url')}`,
    `beecodeai_${Buffer.from(JSON.stringify({ ...installConfig, extra: true })).toString('base64url')}`,
  ])('rejects invalid daemon install config %s', (value) => {
    expect(() => parseDaemonInstallConfig(value)).toThrow()
  })

  it('permits a missing config and an exact private owned identity', async () => {
    const home = await mkdtemp(join(tmpdir(), 'install-contract-'))
    const path = join(home, 'daemon-config.json')
    await expect(
      assertInstallPreflight({
        path,
        expected: identity,
        uid: process.getuid!(),
        gid: process.getgid!(),
      }),
    ).resolves.toEqual({ existing: false, config: null })

    await writeComputerConfigAtomic(path, identity, {
      uid: process.getuid!(),
      gid: process.getgid!(),
    })
    await expect(
      assertInstallPreflight({
        path,
        expected: identity,
        uid: process.getuid!(),
        gid: process.getgid!(),
      }),
    ).resolves.toEqual({ existing: true, config: identity })
  })

  it('fails closed for a different identity, malformed config, wrong mode, or wrong owner', async () => {
    const home = await mkdtemp(join(tmpdir(), 'install-contract-'))
    const path = join(home, 'daemon-config.json')
    await writeFile(path, `${JSON.stringify(identity)}\n`, { mode: 0o600 })

    await expect(
      assertInstallPreflight({
        path,
        expected: {
          ...identity,
          computerId: 536641,
          computerToken: '536641.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        },
        uid: process.getuid!(),
        gid: process.getgid!(),
      }),
    ).rejects.toThrow(/identity conflict/)

    await writeFile(path, '{bad json', { mode: 0o600 })
    await expect(
      assertInstallPreflight({
        path,
        expected: identity,
        uid: process.getuid!(),
        gid: process.getgid!(),
      }),
    ).rejects.toThrow(/invalid existing config/)

    await writeFile(path, `${JSON.stringify(identity)}\n`)
    await chmod(path, 0o644)
    await expect(
      assertInstallPreflight({
        path,
        expected: identity,
        uid: process.getuid!(),
        gid: process.getgid!(),
      }),
    ).rejects.toThrow(/mode 0600/)

    await writeFile(path, `${JSON.stringify(identity)}\n`)
    await chmod(path, 0o600)
    await expect(
      assertInstallPreflight({
        path,
        expected: identity,
        uid: process.getuid!() + 1,
        gid: process.getgid!(),
      }),
    ).rejects.toThrow(/owner/)
  })

  it('rejects a symlink instead of following it as an existing config', async () => {
    const home = await mkdtemp(join(tmpdir(), 'install-contract-'))
    const target = join(home, 'target.json')
    const path = join(home, 'daemon-config.json')
    await writeFile(target, `${JSON.stringify(identity)}\n`, { mode: 0o600 })
    await symlink(target, path)
    await expect(
      assertInstallPreflight({
        path,
        expected: identity,
        uid: process.getuid!(),
        gid: process.getgid!(),
      }),
    ).rejects.toThrow(/symbolic link/)
  })

  it('rejects a symlink data root before chowning or writing through it', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'install-contract-root-link-'))
    const target = await mkdtemp(join(tmpdir(), 'install-contract-target-'))
    const dataRoot = join(parent, 'data-root')
    await symlink(target, dataRoot)
    await expect(
      writeComputerConfigAtomic(join(dataRoot, 'daemon-config.json'), identity, {
        uid: process.getuid!(),
        gid: process.getgid!(),
        dataRoot,
      }),
    ).rejects.toThrow(/data root.*symbolic link/)
    await expect(lstat(join(target, 'daemon-config.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('fails commit when a competing config appears after preparation', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'install-contract-race-'))
    const path = join(dataRoot, 'daemon-config.json')
    const prepared = await prepareComputerConfigWrite(path, identity, {
      uid: process.getuid!(),
      gid: process.getgid!(),
      dataRoot,
      expectedSnapshot: { existing: false, config: null },
    })
    const competing = { ...identity, computerId: 536641 }
    await writeFile(path, `${JSON.stringify(competing)}\n`, { mode: 0o600 })
    await expect(prepared.commit()).rejects.toThrow(/configuration changed during install/)
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(competing)
  })

  it('atomically writes canonical 0600 content', async () => {
    const home = await mkdtemp(join(tmpdir(), 'install-contract-'))
    const path = join(home, 'daemon-config.json')
    await writeComputerConfigAtomic(
      path,
      { ...identity, serverUrl: 'https://server.example.com/' },
      {
        uid: process.getuid!(),
        gid: process.getgid!(),
      },
    )
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(identity)
    expect((await stat(path)).mode & 0o777).toBe(0o600)
  })
})
