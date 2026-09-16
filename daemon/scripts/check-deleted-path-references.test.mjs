import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { checkDeletedPathReferences } from './check-deleted-path-references.mjs'

function repository(t) {
  const cwd = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'deleted-path-check-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd })
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd })
  execFileSync('git', ['config', 'user.name', 'test'], { cwd })
  return cwd
}

function commit(cwd, message) {
  execFileSync('git', ['add', '-A'], { cwd })
  execFileSync('git', ['commit', '-qm', message], { cwd })
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim()
}

function write(cwd, path, contents) {
  const absolute = join(cwd, path)
  const directory = absolute.slice(0, absolute.lastIndexOf('/'))
  execFileSync('mkdir', ['-p', directory])
  writeFileSync(absolute, contents)
}

test('fails on a deleted path retained by a cross-language script', (t) => {
  const cwd = repository(t)
  write(cwd, 'src/retired.ts', 'export const retired = true\n')
  const base = commit(cwd, 'base')
  write(cwd, 'scripts/release.sh', '#!/bin/sh\n# src/retired.ts\n')
  chmodSync(join(cwd, 'scripts/release.sh'), 0o755)
  execFileSync('rm', [join(cwd, 'src/retired.ts')])
  const head = commit(cwd, 'delete')
  const result = checkDeletedPathReferences({ cwd, base, head })
  assert.deepEqual(result.paths, ['src/retired.ts'])
  assert.equal(result.findings.length, 1)
  assert.match(result.findings[0].reference, /scripts\/release\.sh:2:/)
  assert.match(result.findings[0].reference, /src\/retired\.ts/)
})

test('passes after a deleted path reference is removed', (t) => {
  const cwd = repository(t)
  write(cwd, 'src/retired.ts', 'export const retired = true\n')
  const base = commit(cwd, 'base')
  execFileSync('rm', [join(cwd, 'src/retired.ts')])
  const head = commit(cwd, 'delete')
  const result = checkDeletedPathReferences({ cwd, base, head })
  assert.deepEqual(result, { paths: ['src/retired.ts'], findings: [] })
})

test('checks the old path of a rename', (t) => {
  const cwd = repository(t)
  write(cwd, 'src/old-name.ts', 'export const value = 1\n')
  const base = commit(cwd, 'base')
  execFileSync('mv', [join(cwd, 'src/old-name.ts'), join(cwd, 'src/new-name.ts')])
  write(cwd, 'docs/migration.md', 'The old path is src/old-name.ts.\n')
  const head = commit(cwd, 'rename')
  const result = checkDeletedPathReferences({ cwd, base, head })
  assert.deepEqual(result.paths, ['src/old-name.ts'])
  assert.equal(result.findings.length, 1)
  assert.match(result.findings[0].reference, /docs\/migration\.md:1:/)
})

test('ignores ordinary modifications and untracked files', (t) => {
  const cwd = repository(t)
  write(cwd, 'src/kept.ts', 'export const value = 1\n')
  const base = commit(cwd, 'base')
  write(cwd, 'src/kept.ts', 'export const value = 2\n')
  write(cwd, 'untracked.txt', 'src/kept.ts\n')
  const head = commit(cwd, 'modify')
  const result = checkDeletedPathReferences({ cwd, base, head })
  assert.deepEqual(result, { paths: [], findings: [] })
})

test('staged mode reports a retained deleted path', (t) => {
  const cwd = repository(t)
  write(cwd, 'src/retired.ts', 'export const retired = true\n')
  commit(cwd, 'base')
  write(cwd, 'scripts/check.sh', 'src/retired.ts\n')
  execFileSync('rm', [join(cwd, 'src/retired.ts')])
  execFileSync('git', ['add', '-A'], { cwd })
  const result = checkDeletedPathReferences({ cwd, staged: true })
  assert.equal(result.findings.length, 1)
  assert.match(result.findings[0].reference, /scripts\/check\.sh:1:/)
})

test('CLI returns failure and prints the hit location', (t) => {
  const cwd = repository(t)
  write(cwd, 'src/retired.ts', 'export const retired = true\n')
  const base = commit(cwd, 'base')
  write(cwd, 'scripts/release.sh', 'src/retired.ts\n')
  execFileSync('rm', [join(cwd, 'src/retired.ts')])
  const head = commit(cwd, 'delete')
  const script = join(new URL('.', import.meta.url).pathname, 'check-deleted-path-references.mjs')
  const result = spawnSync(process.execPath, [script, '--base', base, '--head', head], {
    cwd,
    encoding: 'utf8',
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /scripts\/release\.sh:1:/)
})

test('#43413 stale production manifest is detected and the merged fix passes', (t) => {
  const cwd = repository(t)
  write(cwd, 'daemon/src/runtime/pi/hooks.ts', 'export const retired = true\n')
  write(
    cwd,
    'daemon/scripts/build-production.mjs',
    "const piRuntimeSources = ['src/runtime/pi/hooks.ts']\n",
  )
  const base = commit(cwd, 'base')
  execFileSync('rm', [join(cwd, 'daemon/src/runtime/pi/hooks.ts')])
  const broken = commit(cwd, 'delete hooks without manifest update')
  const failure = checkDeletedPathReferences({ cwd, base, head: broken })
  assert.equal(failure.findings.length, 1)
  assert.match(failure.findings[0].reference, /daemon\/scripts\/build-production\.mjs:1:/)

  write(cwd, 'daemon/scripts/build-production.mjs', 'const piRuntimeSources = []\n')
  const fixed = commit(cwd, 'remove stale manifest entry')
  assert.deepEqual(checkDeletedPathReferences({ cwd, base, head: fixed }), {
    paths: ['daemon/src/runtime/pi/hooks.ts'],
    findings: [],
  })
})
