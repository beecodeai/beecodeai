import assert from 'node:assert/strict'
import { test } from 'node:test'

import { LINUX_TARGET, WINDOWS_TARGET, sidecarName, targetForMode } from './rust-targets.mjs'

test('compile-windows selects the Windows sidecar on every host', () => {
  assert.equal(sidecarName(targetForMode('compile-windows', 'linux')), 'beecodeai-x86_64-pc-windows-msvc.exe')
  assert.equal(sidecarName(targetForMode('compile-windows', 'win32')), 'beecodeai-x86_64-pc-windows-msvc.exe')
})

test('windows mode keeps the host target sidecar', () => {
  assert.equal(sidecarName(targetForMode('windows', 'linux')), 'beecodeai-x86_64-unknown-linux-gnu')
  assert.equal(sidecarName(targetForMode('windows', 'win32')), 'beecodeai-x86_64-pc-windows-msvc.exe')
})

test('sidecarName maps a target triple to the Tauri externalBin filename', () => {
  assert.equal(sidecarName(WINDOWS_TARGET), 'beecodeai-x86_64-pc-windows-msvc.exe')
  assert.equal(sidecarName(LINUX_TARGET), 'beecodeai-x86_64-unknown-linux-gnu')
  assert.throws(() => targetForMode('bogus', 'linux'), /unknown mode/)
})
