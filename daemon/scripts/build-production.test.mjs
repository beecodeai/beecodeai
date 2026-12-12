import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

// 版本读取器在 deploy：跨模块只走 CLI（不 import）。
const readBunVersion = (repoRoot) =>
  execFileSync(process.execPath, [join(repoRoot, 'deploy/tool-versions.mjs'), '--print', 'bun'], {
    encoding: 'utf8',
  }).trim()

const daemonRoot = fileURLToPath(new URL('..', import.meta.url))
const repositoryRoot = resolve(daemonRoot, '..')

test('rejects the retired Bun 1.3.14 production build runtime', (t) => {
  mkdirSync(join(daemonRoot, 'tmp'), { recursive: true })
  const root = mkdtempSync(join(daemonRoot, 'tmp/build-production-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const bun = join(root, 'bun')
  writeFileSync(bun, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.3.14; fi\nexit 0\n')
  chmodSync(bun, 0o755)

  const gitSha = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repositoryRoot,
    encoding: 'utf8',
  }).trim()
  const result = spawnSync(
    process.execPath,
    ['scripts/build-production.mjs', '--output', join(root, 'out')],
    {
      cwd: daemonRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        BEECODEAI_BUILD_ID: `20260822235959-${gitSha.slice(0, 12)}`,
        PATH: `${root}:${process.env.PATH}`,
      },
    },
  )

  assert.notEqual(result.status, 0)
  assert.match(
    result.stderr,
    new RegExp(
      `Bun ${readBunVersion(repositoryRoot).replaceAll('.', '\\.')} is required, received 1\\.3\\.14`,
    ),
  )
})
