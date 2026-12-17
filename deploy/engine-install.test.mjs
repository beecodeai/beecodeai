import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  GENERATED_PATH,
  renderEngineInstallShell,
} from './provision/generate-engine-install.mjs'

// 目录清单的属主是 daemon；跨模块只走子进程 CLI（不 import）。
const ENGINE_INSTALL_CATALOG = JSON.parse(
  execFileSync(
    process.execPath,
    [join(fileURLToPath(new URL('..', import.meta.url)), 'daemon/scripts/print-runtime-catalog.mjs')],
    { encoding: 'utf8' },
  ),
).catalog

test('provision install commands stay generated from the daemon catalog', () => {
  const actual = readFileSync(GENERATED_PATH, 'utf8')
  assert.equal(actual, renderEngineInstallShell())
})

test('generated shell covers every catalog tool and keeps script timeouts', () => {
  const shell = renderEngineInstallShell()
  for (const toolId of Object.keys(ENGINE_INSTALL_CATALOG)) {
    assert.match(shell, new RegExp('\\[' + toolId + '\\]='))
  }
  assert.equal((shell.match(/--max-time 60/g) ?? []).length, 4)
  assert.match(shell, /\[qwencode\]='curl -fsSL --max-time 60 /)
  assert.match(shell, /\[antigravity\]='rm -f .*; curl -fsSL --max-time 60 /)
})
