import { chmod, lstat, mkdtemp, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assertInstallPreflight,
  parseComputerConfig,
  writeComputerConfigAtomic,
} from '../install-support/config-contract.mjs'

const identity = { computerId: 'computer-1', serverUrl: 'https://server.example.com' }

describe('dependency-free install config contract', () => {
  it('strictly canonicalizes only computerId and serverUrl', () => {
    expect(parseComputerConfig({ ...identity, serverUrl: 'https://server.example.com/' })).toEqual(
      identity,
    )
    expect(() => parseComputerConfig({ ...identity, listenPort: 9690 })).toThrow(/unknown field/)
    expect(() =>
      parseComputerConfig({ ...identity, serverUrl: 'https://server.example.com/path' }),
    ).toThrow(/HTTP\(S\) origin/)
    expect(() => parseComputerConfig({ ...identity, computerId: ' '.repeat(3) })).toThrow(
      /computerId/,
    )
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
        expected: { ...identity, computerId: 'other' },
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

  it.runIf(process.getuid?.() === 0)(
    'owns a newly created data root and config as the target uid and gid',
    async () => {
      const parent = await mkdtemp(join(tmpdir(), 'install-contract-root-'))
      const dataRoot = join(parent, 'data-root')
      const path = join(dataRoot, 'daemon-config.json')
      const uid = 65534
      const gid = 65534
      await writeComputerConfigAtomic(path, identity, { uid, gid, dataRoot })
      expect((await lstat(dataRoot)).uid).toBe(uid)
      expect((await lstat(dataRoot)).gid).toBe(gid)
      expect((await lstat(path)).uid).toBe(uid)
      expect((await lstat(path)).gid).toBe(gid)
    },
  )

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
