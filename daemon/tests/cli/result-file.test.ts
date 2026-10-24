import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  extractResultFile,
  writeCliResultFile,
  writeResultFileBestEffort,
} from '../../src/cli/result-file'

const dirs: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'beecodeai-result-file-'))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('cli result file', () => {
  it('extracts the internal option and leaves the rest intact', () => {
    expect(
      extractResultFile([
        'daemon',
        'install',
        '--deployment',
        'v6',
        '--result-file',
        'C:\\tmp\\r.json',
      ]),
    ).toEqual({ argv: ['daemon', 'install', '--deployment', 'v6'], path: 'C:\\tmp\\r.json' })
    expect(extractResultFile(['daemon', 'status']).path).toBeUndefined()
  })

  it('does not throw when the result file cannot be written', async () => {
    const dir = await tempDir()
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await expect(
        writeResultFileBestEffort(join(dir, 'missing', 'result.json'), {
          exitCode: 1,
          stdout: 'out',
          stderr: 'err',
        }),
      ).resolves.toBeUndefined()
      expect(error).toHaveBeenCalled()
    } finally {
      error.mockRestore()
    }
  })

  it('writes exit code and captured streams atomically', async () => {
    const dir = await tempDir()
    const path = join(dir, 'result.json')
    await writeCliResultFile(path, { exitCode: 1, stdout: 'out', stderr: 'err' })
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
      exitCode: 1,
      stdout: 'out',
      stderr: 'err',
    })
  })
})
