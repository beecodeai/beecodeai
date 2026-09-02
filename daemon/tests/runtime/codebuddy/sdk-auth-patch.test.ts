import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('patched CodeBuddy SDK authentication lifecycle', () => {
  it('cancels while the CLI is still waiting to answer initialize', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codebuddy-auth-patch-'))
    tempDirs.push(dir)
    const cliPath = join(dir, 'hanging-cli.mjs')
    const pidPath = join(dir, 'pid')
    await writeFile(
      cliPath,
      `import { writeFileSync } from 'node:fs'
writeFileSync(process.env.CODEBUDDY_TEST_PID_PATH, String(process.pid))
process.stdin.resume()
`,
    )

    const { unstable_v2_authenticate } = await import('@tencent-ai/agent-sdk')
    const controller = new AbortController()
    const authentication = unstable_v2_authenticate({
      environment: 'internal',
      pathToCodebuddyCode: cliPath,
      executable: process.execPath,
      env: { CODEBUDDY_TEST_PID_PATH: pidPath },
      timeout: 10_000,
      signal: controller.signal,
      onAuthUrl: () => undefined,
    })

    await expect
      .poll(() =>
        access(pidPath).then(
          () => true,
          () => false,
        ),
      )
      .toBe(true)
    const pid = Number(await readFile(pidPath, 'utf8'))
    controller.abort()

    await expect(authentication).rejects.toMatchObject({ type: 'cancelled' })
    await expect.poll(() => isProcessAlive(pid)).toBe(false)
  })
})

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
