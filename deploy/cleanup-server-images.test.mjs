import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

const script = resolve('deploy/cleanup-server-images.sh')

test('skips referenced old images, removes unreferenced images, and reports both', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-cleanup-test-'))
  const log = join(root, 'docker.log')
  const docker = join(root, 'docker')
  writeFileSync(
    docker,
    `#!/bin/sh
printf '%s\n' "$*" >> "$DOCKER_TEST_LOG"
case "$1 $2" in
  "image ls") printf '2026-09-13 00:00:00 +0000 UTC\\tbeecodeai-server:new\\n2026-09-12 00:00:00 +0000 UTC\\tbeecodeai-server:keep\\n2026-09-11 00:00:00 +0000 UTC\\tbeecodeai-server:referenced\\n2026-09-10 00:00:00 +0000 UTC\\tbeecodeai-server:remove\\n';;
  "ps -a") printf 'beecodeai-server:referenced\\told-acceptance\\n';;
  "image rm") [ "$3" = 'beecodeai-server:remove' ];;
  *) exit 0;;
esac
`,
  )
  chmodSync(docker, 0o755)
  const result = spawnSync(script, [], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${root}:${process.env.PATH}`,
      DOCKER_TEST_LOG: log,
      KEEP_IMAGES: '2',
    },
  })
  rmSync(root, { recursive: true, force: true })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /referenced.*old-acceptance/)
  assert.match(result.stdout, /Removing beecodeai-server:remove/)
  assert.match(result.stdout, /skipped_referenced=1/)
})
