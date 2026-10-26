import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildWorkerInitialization,
  runWorkerInitialization,
} from '../../src/services/worker-initialization'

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

  it('skips initialization on Windows', async () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    try {
      await expect(
        runWorkerInitialization({
          cloneRoot,
          allowInitScript: true,
          dbCommand: 'touch win-should-not-run',
        }),
      ).resolves.toBeNull()
      expect(() => readFileSync(join(cloneRoot, 'win-should-not-run'))).toThrow()
    } finally {
      platform.mockRestore()
    }
  })
})

describe('buildWorkerInitialization', () => {
  const base = { repoType: 'git', allowInitScript: true, initSh: 'echo hi' }

  it('builds initialization for an opted-in git repo and passes initSh as dbCommand', () => {
    expect(buildWorkerInitialization(base, '/w')).toEqual({
      cloneRoot: '/w',
      allowInitScript: true,
      dbCommand: 'echo hi',
    })
  })

  it('falls back to the repository init.sh when initSh is null', () => {
    expect(buildWorkerInitialization({ ...base, initSh: null }, '/w')).toEqual({
      cloneRoot: '/w',
      allowInitScript: true,
    })
  })

  it('treats builtin_gitea as git', () => {
    expect(buildWorkerInitialization({ ...base, repoType: 'builtin_gitea' }, '/w')).toEqual({
      cloneRoot: '/w',
      allowInitScript: true,
      dbCommand: 'echo hi',
    })
  })

  it('returns undefined for non-git or not-allowed repos', () => {
    expect(buildWorkerInitialization({ ...base, repoType: 'local_path' }, '/w')).toBeUndefined()
    expect(buildWorkerInitialization({ ...base, repoType: 'empty' }, '/w')).toBeUndefined()
    expect(buildWorkerInitialization({ ...base, allowInitScript: false }, '/w')).toBeUndefined()
  })
})
