import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runWorkerInitialization } from '../../src/services/worker-initialization'

describe('runWorkerInitialization', () => {
  let cloneRoot: string

  beforeEach(() => {
    cloneRoot = mkdtempSync(join(tmpdir(), 'worker-init-'))
  })

  afterEach(() => {
    delete process.env.BEECODEAI_AGENT_ID
    delete process.env.BEECODEAI_TASK_ID
    rmSync(cloneRoot, { recursive: true, force: true })
  })

  it('runs a repository init file through absolute bash without requiring executable mode', async () => {
    const initDir = join(cloneRoot, '.beecodeai')
    mkdirSync(initDir)
    writeFileSync(
      join(initDir, 'init.sh'),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion is intentional.
      'printf "%s|%s|%s|%s" "$PWD" "${BEECODEAI_AGENT_ID-unset}" "${BEECODEAI_TASK_ID-unset}" "$CUSTOM_LOGIN" > init-result',
      { mode: 0o644 },
    )
    process.env.BEECODEAI_AGENT_ID = 'agent-init'
    process.env.BEECODEAI_TASK_ID = 'task-init'
    process.env.CUSTOM_LOGIN = 'login-value'

    await expect(runWorkerInitialization({ cloneRoot, allowInitScript: true })).resolves.toBeNull()
    expect(readFileSync(join(cloneRoot, 'init-result'), 'utf8')).toBe(
      `${cloneRoot}|agent-init|task-init|login-value`,
    )
  })

  it('runs the configured database command instead of the repository file', async () => {
    const initDir = join(cloneRoot, '.beecodeai')
    mkdirSync(initDir)
    writeFileSync(join(initDir, 'init.sh'), 'touch file-init-ran')

    await expect(
      runWorkerInitialization({
        cloneRoot,
        allowInitScript: true,
        dbCommand: 'touch db-init-ran',
      }),
    ).resolves.toBeNull()
    expect(readFileSync(join(cloneRoot, 'db-init-ran'), { flag: 'r' })).toBeDefined()
    expect(() => readFileSync(join(cloneRoot, 'file-init-ran'))).toThrow()
  })

  it('does nothing when repo initialization is not allowed', async () => {
    await expect(
      runWorkerInitialization({
        cloneRoot,
        allowInitScript: false,
        dbCommand: 'touch should-not-run',
      }),
    ).resolves.toBeNull()
    expect(() => readFileSync(join(cloneRoot, 'should-not-run'))).toThrow()
  })

  it('returns the full failure as a nonfatal warning', async () => {
    const warning = await runWorkerInitialization({
      cloneRoot,
      allowInitScript: true,
      dbCommand: 'printf init-stderr >&2; exit 23',
    })
    expect(warning).toContain('初始化脚本执行失败')
    expect(warning).toContain('init-stderr')
    expect(warning).toContain('23')
  })
})
