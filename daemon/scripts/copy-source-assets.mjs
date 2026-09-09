import { copyFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const assets = ['system-prompt.md', 'first-prompt.md', 'memory-maintenance.md']

for (const asset of assets) {
  const source = fileURLToPath(new URL(`../src/services/${asset}`, import.meta.url))
  const destination = fileURLToPath(new URL(`../dist/services/${asset}`, import.meta.url))
  await mkdir(dirname(destination), { recursive: true })
  await copyFile(source, destination)
}
