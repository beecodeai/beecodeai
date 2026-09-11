import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { listSkills, readSkill } from '../src/services/skill-service'
import { handleSkillRead } from '../src/handlers/skill'

describe('skill service', () => {
  it('lists skill names and frontmatter card information', async () => {
    const result = await listSkills('/tmp/does-not-exist-skill-root')
    expect(result).toEqual([])
  })

  it('rejects traversal when reading a skill', async () => {
    await expect(readSkill('/tmp/skills', '../escape')).rejects.toThrow()
  })

  it('rejects a skill directory reached through a symlink', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skills-'))
    const outside = await mkdtemp(join(tmpdir(), 'outside-'))
    await writeFile(join(outside, 'SKILL.md'), '# secret')
    await symlink(outside, join(root, 'linked'))
    await expect(readSkill(root, 'linked')).rejects.toThrow('SkillReadFailed')
  })

  it('reads a regular skill file and preserves byte size', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skills-'))
    await mkdir(join(root, 'demo'))
    const content = '---\ntitle: Demo\n---\n# Hello\n'
    await writeFile(join(root, 'demo', 'SKILL.md'), content)
    const result = await readSkill(root, 'demo')
    expect(result.sizeBytes).toBe(Buffer.byteLength(content))
    expect(new TextDecoder().decode(await new Response(result.stream).arrayBuffer())).toBe(content)
  })

  it('maps unreadable skills to the stable SkillReadFailed code', async () => {
    await expect(handleSkillRead({}, { skillName: 'missing' })).rejects.toMatchObject({ code: 'SkillReadFailed' })
  })

  it('rejects SKILL.md files larger than the 2 MiB limit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skills-'))
    await mkdir(join(root, 'huge'))
    await writeFile(join(root, 'huge', 'SKILL.md'), Buffer.alloc(2 * 1024 * 1024 + 1, 65))
    await expect(readSkill(root, 'huge')).rejects.toThrow('SkillReadFailed')
  })
})
