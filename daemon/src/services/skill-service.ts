import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

export const SKILLS_ROOT = join(homedir(), '.agents', 'skills')
const FRONTMATTER_LIMIT = 16 * 1024
const CONTENT_LIMIT = 2 * 1024 * 1024

export type SkillListItem = { name: string; title: string | null; description: string | null }

function safeName(name: string): boolean {
  return (
    name.length > 0 && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\')
  )
}

function parseFrontmatter(value: string): { title: string | null; description: string | null } {
  if (!value.startsWith('---')) return { title: null, description: null }
  const end = value.indexOf('\n---', 3)
  if (end < 0) return { title: null, description: null }
  const fields = value.slice(3, end).split(/\r?\n/)
  const get = (key: string) => {
    const line = fields.find((item) => item.startsWith(`${key}:`))
    if (!line) return null
    const raw = line
      .slice(key.length + 1)
      .trim()
      .replace(/^['"]|['"]$/g, '')
    return raw || null
  }
  return { title: get('title'), description: get('description') }
}

export async function listSkills(root = SKILLS_ROOT): Promise<SkillListItem[]> {
  const realRoot = await realpath(root).catch(() => null)
  if (!realRoot) return []
  const entries = await readdir(realRoot, { withFileTypes: true }).catch(() => [])
  const result: SkillListItem[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !safeName(entry.name)) continue
    const dirPath = join(realRoot, entry.name)
    const actualDir = await realpath(dirPath).catch(() => null)
    if (actualDir !== dirPath) continue
    const manifest = join(dirPath, 'SKILL.md')
    const actualManifest = await realpath(manifest).catch(() => null)
    if (actualManifest !== manifest) continue
    const header = await readHeader(manifest).catch(() => '')
    const { title, description } = parseFrontmatter(header)
    result.push({ name: entry.name, title, description })
  }
  return result.sort((a, b) => a.name.localeCompare(b.name))
}

async function readHeader(path: string): Promise<string> {
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(FRONTMATTER_LIMIT)
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, 0)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } finally {
    await handle.close()
  }
}

export async function readSkill(
  root: string,
  name: string,
): Promise<{
  stream: ReadableStream<Uint8Array>
  sizeBytes: number
  filename: string
  mediaType: string
}> {
  if (!safeName(name)) throw new Error('SkillInvalidPath')
  const realRoot = await realpath(root).catch(() => {
    throw new Error('SkillReadFailed')
  })
  const candidate = resolve(realRoot, name, 'SKILL.md')
  const rel = relative(realRoot, candidate)
  if (isAbsolute(rel) || rel.startsWith(`..${sep}`) || rel === '..')
    throw new Error('SkillInvalidPath')
  const dirPath = join(realRoot, name)
  const dirStat = await lstat(dirPath).catch(() => {
    throw new Error('SkillReadFailed')
  })
  if (!dirStat.isDirectory()) throw new Error('SkillReadFailed')
  if ((await realpath(dirPath).catch(() => null)) !== dirPath) throw new Error('SkillReadFailed')
  const fileStat = await lstat(candidate).catch(() => {
    throw new Error('SkillReadFailed')
  })
  if (!fileStat.isFile() || (await realpath(candidate).catch(() => null)) !== candidate)
    throw new Error('SkillReadFailed')
  if (fileStat.size > CONTENT_LIMIT) throw new Error('SkillReadFailed')
  const bytes = new Uint8Array(await readFile(candidate))
  return {
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    }),
    sizeBytes: bytes.byteLength,
    filename: 'SKILL.md',
    mediaType: 'text/markdown',
  }
}
