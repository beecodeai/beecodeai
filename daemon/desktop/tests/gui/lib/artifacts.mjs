import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function createArtifacts(root, runId) {
  const dir = join(root, 'artifacts', runId)
  await mkdir(dir, { recursive: true })
  const shots = []
  return {
    dir,
    async screenshot(browser, name) {
      const base64 = await browser.takeScreenshot()
      const file = join(dir, name + '.png')
      await writeFile(file, Buffer.from(base64, 'base64'))
      shots.push({ name, file })
      return file
    },
    async report(extra) {
      await writeFile(join(dir, 'report.json'), JSON.stringify({ runId, screenshots: shots, ...extra }, null, 2))
    },
  }
}
