import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

const script = resolve('deploy/server-container.sh')

test('recreates one constrained bridge container from a local Build ID image', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-deploy-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const log = join(root, 'docker.log')
  const docker = join(root, 'docker')
  const envFile = join(root, 'server.env')
  writeFileSync(
    envFile,
    [
      'BEECODEAI_SERVER_DATABASE_URL=postgresql://app:TEST_ONLY_FAKE_pw@pg17:5432/beecodeai',
      'BEECODEAI_SERVER_MEILISEARCH_URL=http://meilisearch:7700',
      'BEECODEAI_SERVER_MEILISEARCH_API_KEY=search-key',
      '',
    ].join('\n'),
  )
  writeFileSync(
    docker,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "$DOCKER_TEST_LOG"\ncase "$1 $2" in\n  "image inspect"|"container inspect") exit 0 ;;\n  "inspect --format") printf 'healthy\\n'; exit 0 ;;\n  "run -d") printf 'container-id\\n'; exit 0 ;;\n  *) exit 0 ;;\nesac\n`,
  )
  chmodSync(docker, 0o755)
  const buildId = '20260816190500-0123456789ab'
  const result = spawnSync(script, [], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${root}:${process.env.PATH}`,
      DOCKER_TEST_LOG: log,
      BUILD_ID: buildId,
      TAILSCALE_IP: '100.64.1.2',
      SERVER_PUBLIC_URL: 'http://100.64.1.2:9630',
      SERVER_INTERNAL_URL: 'http://beecodeai-server.internal:9630',
      SERVER_ENV_FILE: envFile,
      CPU_LIMIT: '1.5',
      MEMORY_LIMIT: '2g',
      LOG_MAX_SIZE: '20m',
      LOG_MAX_FILE: '4',
      DOCKER_NETWORK: 'search-shared',
      DEPLOYMENT: 'v7',
    },
  })
  assert.equal(result.status, 0, result.stderr)
  const calls = readFileSync(log, 'utf8')
  assert.match(calls, new RegExp(`image inspect beecodeai-server:${buildId}`))
  assert.match(calls, /stop --time 20 beecodeai-server/)
  assert.match(calls, /rm beecodeai-server/)
  assert.match(calls, /run -d --name beecodeai-server/)
  assert.match(calls, /--restart unless-stopped/)
  assert.match(calls, /--cpus 1.5/)
  assert.match(calls, /--memory 2g/)
  assert.match(calls, /--log-driver json-file/)
  assert.match(calls, /--log-opt max-size=20m/)
  assert.match(calls, /--log-opt max-file=4/)
  assert.match(calls, /--network search-shared/)
  assert.match(calls, /--publish 100.64.1.2:9630:9630/)
  assert.match(calls, /--volume beecodeai-server-attachments:\/var\/lib\/beecodeai-server\/attachments/)
  assert.match(
    calls,
    /--volume \/var\/lib\/beecodeai-server\/artifacts:\/var\/lib\/beecodeai-server\/artifacts:ro/,
  )
  assert.match(
    calls,
    /--env BEECODEAI_SERVER_ARTIFACTS_DIR=\/var\/lib\/beecodeai-server\/artifacts/,
  )
  assert.match(calls, /--env BEECODEAI_SERVER_DEPLOYMENT=v7/)
  assert.match(calls, /--env BEECODEAI_SERVER_PUBLIC_URL=http:\/\/100\.64\.1\.2:9630/)
  assert.match(
    calls,
    /--env BEECODEAI_SERVER_INTERNAL_URL=http:\/\/beecodeai-server\.internal:9630/,
  )
  assert.match(calls, new RegExp(`beecodeai-server:${buildId}`))
  assert.doesNotMatch(calls, /BEECODEAI_SERVER_DB_PATH/)
  assert.doesNotMatch(calls, /--network host/)
})

test('starts without Meilisearch settings so the App can configure them at runtime', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-deploy-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const log = join(root, 'docker.log')
  const docker = join(root, 'docker')
  const envFile = join(root, 'server.env')
  writeFileSync(
    envFile,
    'BEECODEAI_SERVER_DATABASE_URL=postgresql://app:TEST_ONLY_FAKE_pw@pg17:5432/beecodeai\n',
  )
  writeFileSync(
    docker,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "$DOCKER_TEST_LOG"\ncase "$1 $2" in\n  "image inspect"|"container inspect") exit 0 ;;\n  "inspect --format") printf 'healthy\\n'; exit 0 ;;\n  "run -d") printf 'container-id\\n'; exit 0 ;;\n  *) exit 0 ;;\nesac\n`,
  )
  chmodSync(docker, 0o755)

  const result = spawnSync(script, [], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${root}:${process.env.PATH}`,
      DOCKER_TEST_LOG: log,
      BUILD_ID: '20260816190500-0123456789ab',
      TAILSCALE_IP: '100.64.1.2',
      SERVER_PUBLIC_URL: 'http://100.64.1.2:9630',
      SERVER_INTERNAL_URL: 'http://beecodeai-server.internal:9630',
      SERVER_ENV_FILE: envFile,
    },
  })

  assert.equal(result.status, 0, result.stderr)
  const calls = readFileSync(log, 'utf8')
  assert.match(calls, /--env-file /)
  // 未设置 DEPLOYMENT 时传空值：Server 读作 null，不阻塞启动
  assert.match(calls, /--env BEECODEAI_SERVER_DEPLOYMENT= /)
  assert.doesNotMatch(calls, /BEECODEAI_SERVER_MEILISEARCH/)
})

test('requires the database URL before invoking Docker', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-deploy-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const envFile = join(root, 'server.env')
  writeFileSync(envFile, 'BEECODEAI_SERVER_PUBLIC_URL=http://example.test\n')

  const result = spawnSync(script, [], {
    encoding: 'utf8',
    env: {
      ...process.env,
      BUILD_ID: '20260816190500-0123456789ab',
      TAILSCALE_IP: '100.64.1.2',
      SERVER_PUBLIC_URL: 'http://100.64.1.2:9630',
      SERVER_INTERNAL_URL: 'http://beecodeai-server.internal:9630',
      SERVER_ENV_FILE: envFile,
    },
  })

  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /BEECODEAI_SERVER_DATABASE_URL/)
})

test('rejects a non-canonical Build ID before invoking Docker', () => {
  const result = spawnSync(script, [], {
    encoding: 'utf8',
    env: { ...process.env, BUILD_ID: 'latest' },
  })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /BUILD_ID/)
})

test('mounts a custom read-only artifacts directory', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-deploy-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const log = join(root, 'docker.log')
  const docker = join(root, 'docker')
  const envFile = join(root, 'server.env')
  const artifactsDir = join(root, 'host-artifacts')
  writeFileSync(
    envFile,
    'BEECODEAI_SERVER_DATABASE_URL=postgresql://app:TEST_ONLY_FAKE_pw@pg17:5432/beecodeai\n',
  )
  writeFileSync(
    docker,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "$DOCKER_TEST_LOG"\ncase "$1 $2" in\n  "image inspect"|"container inspect") exit 0 ;;\n  "inspect --format") printf 'healthy\\n'; exit 0 ;;\n  "run -d") printf 'container-id\\n'; exit 0 ;;\n  *) exit 0 ;;\nesac\n`,
  )
  chmodSync(docker, 0o755)

  const result = spawnSync(script, [], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${root}:${process.env.PATH}`,
      DOCKER_TEST_LOG: log,
      BUILD_ID: '20260816190500-0123456789ab',
      TAILSCALE_IP: '100.64.1.2',
      SERVER_PUBLIC_URL: 'http://100.64.1.2:9630',
      SERVER_INTERNAL_URL: 'http://beecodeai-server.internal:9630',
      SERVER_ENV_FILE: envFile,
      ARTIFACTS_DIR: artifactsDir,
    },
  })

  assert.equal(result.status, 0, result.stderr)
  const calls = readFileSync(log, 'utf8')
  assert.ok(calls.includes(`--volume ${artifactsDir}:${artifactsDir}:ro`), calls)
  assert.ok(calls.includes(`--env BEECODEAI_SERVER_ARTIFACTS_DIR=${artifactsDir}`), calls)
})
