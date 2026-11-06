import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  readWindowsDesktopSettings,
  resolveWindowsRunAsAdmin,
  windowsDesktopSettingsPath,
  writeWindowsDesktopSettings,
  writeWindowsRunAsAdmin,
} from '../../src/cli/windows-desktop-settings'

const dirs: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'beecodeai-desktop-settings-'))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('windows host settings', () => {
  it('returns null when the file is missing', async () => {
    const dir = await tempDir()
    await expect(readWindowsDesktopSettings(windowsDesktopSettingsPath(dir))).resolves.toBeNull()
  })

  it('resolves admin mode from the setting when present', () => {
    const task = { definition: { runLevel: 'Limited' } }
    expect(resolveWindowsRunAsAdmin({ runAsAdmin: true }, task)).toBe(true)
    expect(
      resolveWindowsRunAsAdmin({ runAsAdmin: false }, { definition: { runLevel: 'Highest' } }),
    ).toBe(false)
  })

  it('derives admin mode from the current task when the setting is missing', () => {
    expect(resolveWindowsRunAsAdmin(null, { definition: { runLevel: 'Highest' } })).toBe(true)
    expect(resolveWindowsRunAsAdmin(null, { definition: { runLevel: 'Limited' } })).toBe(false)
    expect(resolveWindowsRunAsAdmin(null, { definition: null })).toBe(false)
  })

  it('round-trips and preserves keepAwake when writing runAsAdmin', async () => {
    const dir = await tempDir()
    const path = windowsDesktopSettingsPath(dir)
    await writeWindowsDesktopSettings(path, { keepAwake: false, runAsAdmin: false })
    await writeWindowsRunAsAdmin(path, true)
    const stored = await readWindowsDesktopSettings(path)
    expect(stored).toEqual({ keepAwake: false, runAsAdmin: true })
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ keepAwake: false, runAsAdmin: true })
  })

  it('treats invalid JSON as missing', async () => {
    const dir = await tempDir()
    const path = windowsDesktopSettingsPath(dir)
    await writeFile(path, '{not json', 'utf8')
    await expect(readWindowsDesktopSettings(path)).resolves.toBeNull()
  })
})
