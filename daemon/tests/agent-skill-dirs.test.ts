import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { claudeSkillBridgeDir, codebuddySessionSkillDirs } from '../src/services/agent-skill-dirs'
import { resolveHomeDir } from '../src/services/home-dir'

describe('resolveHomeDir', () => {
  it('prefers HOME', () => {
    expect(resolveHomeDir({ HOME: '/home/agent', USERPROFILE: 'C:\\Users\\agent' })).toBe(
      '/home/agent',
    )
  })

  it('falls back to USERPROFILE then HOMEDRIVE+HOMEPATH', () => {
    expect(resolveHomeDir({ USERPROFILE: 'C:\\Users\\agent' })).toBe('C:\\Users\\agent')
    expect(resolveHomeDir({ HOMEDRIVE: 'C:', HOMEPATH: '\\Users\\agent' })).toBe('C:\\Users\\agent')
  })
})

describe('agent skill dirs', () => {
  let home: string
  let dataDir: string
  let originalDataDir: string | undefined

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'skills-home-'))
    dataDir = await mkdtemp(join(tmpdir(), 'skills-data-'))
    originalDataDir = process.env.BEECODEAI_DIR
    process.env.BEECODEAI_DIR = dataDir
    await mkdir(join(home, '.agents', 'skills', 'demo'), { recursive: true })
    await writeFile(
      join(home, '.agents', 'skills', 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: demo\n---\n',
    )
  })

  afterEach(async () => {
    if (originalDataDir === undefined) delete process.env.BEECODEAI_DIR
    else process.env.BEECODEAI_DIR = originalDataDir
    await rm(home, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  })

  it('creates the Claude bridge link and is idempotent', async () => {
    const bridge = claudeSkillBridgeDir({ HOME: home })
    expect(bridge).toBe(join(dataDir, 'runtime', 'claude-skills'))
    const link = join(bridge!, '.claude', 'skills')
    expect(realpathSync(link)).toBe(realpathSync(join(home, '.agents', 'skills')))

    const again = claudeSkillBridgeDir({ HOME: home })
    expect(again).toBe(bridge)
    expect(realpathSync(link)).toBe(realpathSync(join(home, '.agents', 'skills')))
  })

  it('re-points a stale bridge link', async () => {
    const other = await mkdtemp(join(tmpdir(), 'skills-other-'))
    const bridge = claudeSkillBridgeDir({ HOME: home })!
    const link = join(bridge, '.claude', 'skills')
    await rm(link, { force: true })
    await symlink(other, link, 'dir')

    expect(claudeSkillBridgeDir({ HOME: home })).toBe(bridge)
    expect(realpathSync(link)).toBe(realpathSync(join(home, '.agents', 'skills')))
    await rm(other, { recursive: true, force: true })
  })

  it('keeps a real directory at the bridge path and returns null', async () => {
    const bridge = join(dataDir, 'runtime', 'claude-skills')
    const link = join(bridge, '.claude', 'skills')
    await mkdir(link, { recursive: true })

    expect(claudeSkillBridgeDir({ HOME: home })).toBeNull()
    expect(await readlink(link).catch(() => null)).toBeNull()
  })

  it('returns null when the master skills directory is missing', async () => {
    const emptyHome = await mkdtemp(join(tmpdir(), 'skills-empty-'))
    expect(claudeSkillBridgeDir({ HOME: emptyHome })).toBeNull()
    expect(codebuddySessionSkillDirs({ HOME: emptyHome })).toBeUndefined()
    await rm(emptyHome, { recursive: true, force: true })
  })

  it('appends the CodeBuddy skill root and preserves existing entries', async () => {
    const master = join(home, '.agents', 'skills')
    expect(codebuddySessionSkillDirs({ HOME: home })).toBe(master)
    expect(
      codebuddySessionSkillDirs({
        HOME: home,
        CODEBUDDY_SESSION_SKILL_DIRS: ['/one', '/two'].join(delimiter),
      }),
    ).toBe(['/one', '/two', master].join(delimiter))
  })

  it('dedupes an existing CodeBuddy entry', async () => {
    const master = join(home, '.agents', 'skills')
    expect(
      codebuddySessionSkillDirs({
        HOME: home,
        CODEBUDDY_SESSION_SKILL_DIRS: [master].join(delimiter),
      }),
    ).toBe(master)
  })

  it('uses a junction on Windows', async () => {
    const bridge = claudeSkillBridgeDir({ HOME: home }, 'win32')
    expect(bridge).toBe(join(dataDir, 'runtime', 'claude-skills'))
    const link = join(bridge!, '.claude', 'skills')
    expect(realpathSync(link)).toBe(realpathSync(join(home, '.agents', 'skills')))
    expect(await readlink(link)).toBeTruthy()
  })
})
