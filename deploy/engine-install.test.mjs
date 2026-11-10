import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  ENGINE_INSTALL_CATALOG,
} from '../daemon/src/runtime/engine-install-catalog.js'
import {
  GENERATED_PATH,
  renderEngineInstallShell,
} from './provision/generate-engine-install.mjs'

test('provision install commands stay generated from the daemon catalog', () => {
  const actual = readFileSync(GENERATED_PATH, 'utf8')
  assert.equal(actual, renderEngineInstallShell())
})

test('generated shell covers every catalog tool and keeps script timeouts', () => {
  const shell = renderEngineInstallShell()
  for (const toolId of Object.keys(ENGINE_INSTALL_CATALOG)) {
    assert.match(shell, new RegExp('\\[' + toolId + '\\]='))
  }
  assert.equal((shell.match(/--max-time 60/g) ?? []).length, 3)
  assert.match(shell, /\[qwencode\]='curl -fsSL --max-time 60 /)
})
