import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parse as parseYaml } from 'yaml'

export const SKILLS_ROOT = join(homedir(), '.agents', 'skills')
const FRONTMATTER_LIMIT = 16 * 1024
const CONTENT_LIMIT = 2 * 1024 * 1024

export type SkillListItem = { name: string; description: string | null }

function safeName(name: string): boolean {
  return (
    name.length > 0 && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\')
  )
}

/** 解析 SKILL.md 首段 frontmatter，仅取规范标量字段 description（Agent Skills 规范：name/description 必需、YAML 格式）。 */
function parseFrontmatter(value: string): { description: string | null } {
  // CRLF 文件先规范化，避免行尾 \r 混入 yaml 标量值
  const text = value.includes('\r\n') ? value.replace(/\r\n/g, '\n') : value
  if (!text.startsWith('---')) return { description: null }
  const end = text.indexOf('\n---', 3)
  if (end < 0) return { description: null }
  const raw = text.slice(3, end)
  let data: unknown
  try {
    data = parseYaml(raw)
  } catch {
    return { description: null }
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return { description: null }
  }
  const description = (data as Record<string, unknown>).description
  return {
    description: typeof description === 'string' && description.length > 0 ? description : null,
  }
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
    const { description } = parseFrontmatter(header)
    result.push({ name: entry.name, description })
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
  body: Uint8Array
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
    // Bun 真实 socket 对裸 ReadableStream 会丢弃显式 Content-Length（变 chunked），
    // 导致 Server 代理按合同拒收；确定长度的 body（bytes）必须优先，与 workfile 出口语义一致。
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    }),
    body: bytes,
    sizeBytes: bytes.byteLength,
    filename: 'SKILL.md',
    mediaType: 'text/markdown',
  }
}
