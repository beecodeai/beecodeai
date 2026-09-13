import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { handleSkillRead } from '../src/handlers/skill'
import { listSkills, readSkill } from '../src/services/skill-service'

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

  it('returns a determined-length bytes body that matches sizeBytes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skills-'))
    await mkdir(join(root, 'demo'))
    const content = '---\nname: demo\ndescription: Demo skill\n---\n# Hello\n'
    await writeFile(join(root, 'demo', 'SKILL.md'), content)
    const result = await readSkill(root, 'demo')
    expect(result.sizeBytes).toBe(Buffer.byteLength(content))
    expect(result.body).toBeInstanceOf(Uint8Array)
    expect(result.body.byteLength).toBe(Buffer.byteLength(content))
    expect(new TextDecoder().decode(result.body)).toBe(content)
    expect(new TextDecoder().decode(await new Response(result.stream).arrayBuffer())).toBe(content)
  })

  it('maps unreadable skills to the stable SkillReadFailed code', async () => {
    await expect(handleSkillRead({}, { skillName: 'missing' })).rejects.toMatchObject({
      code: 'SkillReadFailed',
    })
  })

  it('rejects SKILL.md files larger than the 2 MiB limit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skills-'))
    await mkdir(join(root, 'huge'))
    await writeFile(join(root, 'huge', 'SKILL.md'), Buffer.alloc(2 * 1024 * 1024 + 1, 65))
    await expect(readSkill(root, 'huge')).rejects.toThrow('SkillReadFailed')
  })

  it('parses block-scalar and quoted descriptions per the YAML standard', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skills-'))
    await mkdir(join(root, 'block'))
    await writeFile(
      join(root, 'block', 'SKILL.md'),
      '---\nname: block\ndescription: |\n  First line of a block scalar.\n  Second line stays attached.\n---\n# Body\n',
    )
    await mkdir(join(root, 'quoted'))
    await writeFile(
      join(root, 'quoted', 'SKILL.md'),
      '---\nname: quoted\ndescription: "Quoted: with colon and trailing spaces.   "\n---\n# Body\n',
    )
    const result = await listSkills(root)
    expect(result).toEqual([
      {
        name: 'block',
        description: 'First line of a block scalar.\nSecond line stays attached.\n',
      },
      // 双引号 YAML 标量按规范保留尾随空格——与手写 strip 行为的区分点
      { name: 'quoted', description: 'Quoted: with colon and trailing spaces.   ' },
    ])
  })

  it('falls back to a null description instead of dropping the entry on bad YAML', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skills-'))
    await mkdir(join(root, 'broken'))
    await writeFile(
      join(root, 'broken', 'SKILL.md'),
      '---\nname: [unclosed\n  bad yaml: :::\n---\n# Body\n',
    )
    await mkdir(join(root, 'good'))
    await writeFile(join(root, 'good', 'SKILL.md'), '---\nname: good\ndescription: Fine\n---\n')
    const result = await listSkills(root)
    expect(result).toEqual([
      { name: 'broken', description: null },
      { name: 'good', description: 'Fine' },
    ])
  })

  it('handles CRLF frontmatter and non-string description values', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skills-'))
    await mkdir(join(root, 'crlf'))
    await writeFile(
      join(root, 'crlf', 'SKILL.md'),
      '---\r\nname: crlf\r\ndescription: Windows lines\r\n---\r\n# Body\r\n',
    )
    await mkdir(join(root, 'numeric'))
    await writeFile(join(root, 'numeric', 'SKILL.md'), '---\nname: numeric\ndescription: 42\n---\n')
    const result = await listSkills(root)
    expect(result).toEqual([
      { name: 'crlf', description: 'Windows lines' },
      { name: 'numeric', description: null },
    ])
  })
})
