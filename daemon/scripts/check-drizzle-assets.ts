import { spawnSync } from 'node:child_process'
import { cp, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

async function inventory(root: string): Promise<Map<string, Buffer>> {
  const result = new Map<string, Buffer>()
  async function visit(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await visit(path)
      else result.set(path.slice(root.length + 1), await readFile(path))
    }
  }
  await visit(root)
  return result
}

const project = resolve(import.meta.dirname, '..')
const current = join(project, 'drizzle')
const temp = await mkdtemp(join(tmpdir(), 'beecodeai-drizzle-check-'))
try {
  await cp(current, join(temp, 'drizzle'), { recursive: true })
  for (const name of ['package.json', 'package-lock.json', 'drizzle.config.ts', 'tsconfig.json'])
    await cp(join(project, name), join(temp, name))
  await cp(join(project, 'src'), join(temp, 'src'), { recursive: true })
  await cp(join(project, 'node_modules'), join(temp, 'node_modules'), {
    recursive: true,
  })
  const result = spawnSync(join(temp, 'node_modules/.bin/drizzle-kit'), ['generate'], {
    cwd: temp,
    encoding: 'utf8',
  })
  if (result.status !== 0) throw new Error(result.stderr || result.stdout)
  const [before, after] = await Promise.all([inventory(current), inventory(join(temp, 'drizzle'))])
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort()
  const changed = paths.filter(
    (path) => !before.get(path)?.equals(after.get(path) ?? Buffer.alloc(0)),
  )
  if (changed.length) throw new Error(`Drizzle assets are stale: ${changed.join(', ')}`)
} finally {
  await rm(temp, { recursive: true, force: true })
}
