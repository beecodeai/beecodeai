import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  checkBunVersion,
  readBunVersion,
  writeBunVersion,
} from './tool-versions.mjs'

const root = new URL('..', import.meta.url).pathname

test('Bun version files are generated from .mise.toml', () => {
  const version = readBunVersion()
  assert.match(version, /^\d+\.\d+\.\d+$/)
  assert.deepEqual(checkBunVersion(), [])
})

test('server Dockerfile takes Bun version from a required build arg', () => {
  const dockerfile = readFileSync(join(root, 'server/Dockerfile'), 'utf8')
  assert.match(dockerfile, /^# check=skip=InvalidDefaultArgInFrom$/m)
  assert.match(dockerfile, /^ARG BUN_VERSION$/m)
  assert.match(dockerfile, /^FROM oven\/bun:\$\{BUN_VERSION\}-slim AS runtime$/m)
  assert.doesNotMatch(dockerfile, /oven\/bun:\d/)
})

test('every server image build passes BUN_VERSION', () => {
  const products = readFileSync(join(root, 'deploy/build-products.mjs'), 'utf8')
  const publish = readFileSync(join(root, 'deploy/publish-images.mjs'), 'utf8')
  assert.equal((products.match(/BUN_VERSION=\$\{bunVersion\}/g) ?? []).length, 2)
  assert.match(publish, /BUN_VERSION=" \+ bunVersion/)
})

test('checks and syncs a drifted package.json copy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bun-version-'))
  try {
    mkdirSync(join(dir, 'server'))
    mkdirSync(join(dir, 'daemon'))
    mkdirSync(join(dir, 'deploy/provision/lib'), { recursive: true })
    for (const relative of [
      '.mise.toml',
      'server/package.json',
      'daemon/package.json',
      'deploy/provision/lib/config.py',
      'deploy/provision/provision.example.yaml',
    ]) {
      copyFileSync(join(root, relative), join(dir, relative))
    }
    const pkgPath = join(dir, 'server/package.json')
    const drifted = readFileSync(pkgPath, 'utf8').replace(
      '"packageManager": "bun@' + readBunVersion() + '"',
      '"packageManager": "bun@0.0.0"',
    )
    writeFileSync(pkgPath, drifted)
    assert.match(checkBunVersion(dir).join('\n'), /server\/package\.json/)

    writeBunVersion(dir)
    assert.deepEqual(checkBunVersion(dir), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
