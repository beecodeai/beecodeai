import { copyFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const source = fileURLToPath(new URL('../src/services/system-prompt.md', import.meta.url))
const destination = fileURLToPath(new URL('../dist/services/system-prompt.md', import.meta.url))

await mkdir(dirname(destination), { recursive: true })
await copyFile(source, destination)
