/**
 * wrapper 集成测试 — 渲染后 guard wrapper 端到端行为
 *
 * 用临时 fake 真实二进制 + 渲染后 wrapper 测试：
 * - 非危险命令 → 直接 exec bake 的真实二进制（无缓存文件）
 * - 多 wrapper PATH → 仍选择 bake 的真实二进制
 * - wrapper 缺失 → stub fail-closed
 *
 * 危险命令只在 command-guard / runner 纯单测中验证，避免集成测试执行 push。
 */
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { renderGuardWrappers } from '../../src/services/real-bin'

const BIN_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin')

let fakeRealDir: string
let otherWrapperDir: string
let wrappersDir: string
let testPath: string

/** fake 真实二进制：打印可识别标记 + 参数，exit 0 */
function putFakeReal(name: string): void {
  const p = join(fakeRealDir, name)
  writeFileSync(p, `#!/usr/bin/env bash\necho "FAKE_${name.toUpperCase()}_CALLED $*"\nexit 0\n`)
  chmodSync(p, 0o755)
}

/** 创建 guard wrapper 脚本（含 sentinel，模拟另一个 daemon 实例的 wrapper） */
function putGuardWrapper(dir: string, name: string): void {
  const p = join(dir, name)
  writeFileSync(
    p,
    `#!/usr/bin/env bash\n# guard wrapper for ${name}\nREAL="$(beecodeai __internal guard ${name} -- "$@")" || exit $?\nexec "$REAL" "$@"\n`,
  )
  chmodSync(p, 0o755)
}

/** 运行渲染后的 wrapper（PATH = wrappersDir : BIN_DIR : otherWrapperDir : fakeReal : 系统），返回结果 */
function runWrapped(tool: string, args: string[], timeout = 30_000) {
  const env = { ...process.env, PATH: testPath }
  delete env.BEECODEAI_TASK_ID
  delete env.BEECODEAI_AGENT_ID
  return spawnSync(join(wrappersDir, tool), args, {
    encoding: 'utf8',
    cwd: fakeRealDir,
    env,
    timeout,
  })
}

beforeAll(() => {
  fakeRealDir = mkdtempSync(join(tmpdir(), 'wrap-real-'))
  otherWrapperDir = mkdtempSync(join(tmpdir(), 'wrap-other-'))
  wrappersDir = mkdtempSync(join(tmpdir(), 'wrap-gen-'))

  putFakeReal('git')
  putFakeReal('gh')
  putGuardWrapper(otherWrapperDir, 'git') // 另一个 daemon 实例的 git wrapper

  // 渲染 guard wrapper 到临时目录（bake 真实路径）
  testPath = [wrappersDir, BIN_DIR, otherWrapperDir, fakeRealDir, process.env.PATH ?? ''].join(
    delimiter,
  )
  renderGuardWrappers({ wrappersDir, pathEnv: testPath })
})

afterAll(() => {
  rmSync(fakeRealDir, { recursive: true, force: true })
  rmSync(otherWrapperDir, { recursive: true, force: true })
  rmSync(wrappersDir, { recursive: true, force: true })
})

describe('wrapper 集成', () => {
  it('放行命令 exec 到真实二进制（非 wrapper 自身）', () => {
    const r = runWrapped('git', ['status'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('FAKE_GIT_CALLED status')
  })

  it('非 merge gh 命令走快速路径 exec 到 fakeReal', () => {
    const r = runWrapped('gh', ['pr', 'view'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('FAKE_GH_CALLED pr view')
  })

  it('多 wrapper PATH 场景：渲染后 wrapper 直接 exec baked 路径，不受其他 wrapper 影响', () => {
    // PATH = [wrappersDir, BIN_DIR, otherWrapperDir, fakeRealDir, ...]
    // 渲染后 wrapper 内 bake 了 fakeRealDir/git，直接 exec，不查 PATH 不调 resolveRealBin
    const r = runWrapped('git', ['status'], 10_000)
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('FAKE_GIT_CALLED status')
  })

  it('session wrapper 缺失时 PATH 降级到 BIN_DIR stub → exit 127（fail-closed）', () => {
    // 删除 git 渲染产物，验证 stub 兜底
    const gitWrapper = join(wrappersDir, 'git')
    const saved = existsSync(gitWrapper) ? readFileSync(gitWrapper, 'utf8') : null
    if (saved) rmSync(gitWrapper)

    try {
      // 通过 PATH 查找 git（非直接路径），验证 stub 兜底
      const r = spawnSync('git', ['status'], {
        encoding: 'utf8',
        env: { ...process.env, PATH: testPath },
        timeout: 10_000,
      })
      expect(r.status).toBe(127)
      expect(r.stderr).toContain('not available')
    } finally {
      if (saved) {
        mkdirSync(wrappersDir, { recursive: true })
        writeFileSync(gitWrapper, saved, { mode: 0o755 })
      }
    }
  })
})

describe('session beecodeai wrapper', () => {
  it('keeps the session wrapper first when a tool starts a non-interactive login bash', () => {
    const dir = mkdtempSync(join(tmpdir(), 'beecodeai-login-shell-wrapper-'))
    const realCli = join(dir, 'real-beecodeai')
    const renderedDir = join(dir, 'wrappers')
    const originalBashEnv = join(dir, 'original-bash-env')
    writeFileSync(realCli, '#!/bin/bash\nprintf "session-cli\\n"\n', {
      mode: 0o755,
    })
    writeFileSync(originalBashEnv, 'export ORIGINAL_BASH_ENV_LOADED=yes\n', {
      mode: 0o600,
    })

    try {
      renderGuardWrappers({
        wrappersDir: renderedDir,
        pathEnv: process.env.PATH,
        bashEnv: originalBashEnv,
        cliContext: { executable: realCli },
      })
      const result = spawnSync(
        '/bin/bash',
        ['-lc', 'beecodeai && printf "%s\\n" "$ORIGINAL_BASH_ENV_LOADED"'],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: [renderedDir, process.env.PATH ?? ''].join(delimiter),
            BASH_ENV: join(renderedDir, '.beecodeai-bash-env'),
          },
        },
      )

      expect(result.status).toBe(0)
      expect(result.stdout).toBe('session-cli\nyes\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('executes the absolute CLI with exact argv and inherits the canonical context env', () => {
    const dir = mkdtempSync(join(tmpdir(), 'beecodeai-session-wrapper-'))
    const realCli = join(dir, 'real beecodeai')
    const renderedDir = join(dir, 'wrappers')
    writeFileSync(
      realCli,
      '#!/bin/bash\nprintf "%s\\n" "$BEECODEAI_SESSION_CONTEXT"\nprintf "<%s>\\n" "$@"\n',
      { mode: 0o755 },
    )
    try {
      renderGuardWrappers({
        wrappersDir: renderedDir,
        pathEnv: process.env.PATH,
        cliContext: { executable: realCli },
      })
      const result = spawnSync(
        join(renderedDir, 'beecodeai'),
        ['', 'Unicode-艺爪', 'quote"value', 'C:\\path with space\\'],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            BEECODEAI_SESSION_CONTEXT: 'encoded-session-context',
          },
        },
      )

      expect(result.status).toBe(0)
      expect(result.stdout).toBe(
        'encoded-session-context\n<>\n<Unicode-艺爪>\n<quote"value>\n<C:\\path with space\\>\n',
      )
      const rendered = readFileSync(join(renderedDir, 'beecodeai'), 'utf8')
      expect(rendered).not.toContain('encoded-session-context')
      expect(rendered).not.toContain('--session-context')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('passes canonical context through Guard while preserving the original tool argv', () => {
    const dir = mkdtempSync(join(tmpdir(), 'beecodeai-guard-wrapper-'))
    const realCli = join(dir, 'real-beecodeai')
    const realGit = join(dir, 'git')
    const renderedDir = join(dir, 'wrappers')
    const trace = join(dir, 'guard-trace')
    writeFileSync(
      realCli,
      `#!/bin/bash
printf '%s|%s\n' "$BEECODEAI_SESSION_CONTEXT" "$*" > ${JSON.stringify(trace)}
printf '%s\n' ${JSON.stringify(realGit)}
`,
      { mode: 0o755 },
    )
    writeFileSync(realGit, '#!/bin/bash\nprintf "<%s>\\n" "$@"\n', {
      mode: 0o755,
    })

    try {
      renderGuardWrappers({
        wrappersDir: renderedDir,
        pathEnv: [dir, process.env.PATH ?? ''].join(delimiter),
        cliContext: { executable: realCli },
      })
      const result = spawnSync(
        join(renderedDir, 'git'),
        ['push', '--force-with-lease', '', 'Unicode-艺爪', 'C:\\path with space\\'],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: [renderedDir, process.env.PATH ?? ''].join(delimiter),
            BEECODEAI_SESSION_CONTEXT: 'encoded-session-context',
          },
        },
      )

      expect(result.status).toBe(0)
      expect(readFileSync(trace, 'utf8').trim()).toBe(
        'encoded-session-context|__internal guard git -- push --force-with-lease  Unicode-艺爪 C:\\path with space\\',
      )
      expect(result.stdout).toBe(
        '<push>\n<--force-with-lease>\n<>\n<Unicode-艺爪>\n<C:\\path with space\\>\n',
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
