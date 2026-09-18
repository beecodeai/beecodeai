import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

const script = resolve('deploy/enterprise/deploy.sh')
const buildIdA = '20260917120000-0123456789ab'
const buildIdB = '20260917130000-abcdefabcdef'
const port = '19931'

function fakeDocker(root) {
  const log = join(root, 'docker.log')
  const bin = join(root, 'bin')
  mkdirSync(bin, { recursive: true })
  const docker = join(bin, 'docker')
  const lines = [
    '#!/bin/sh',
    "printf '%s\\n' \"$*\" >> \"$DOCKER_TEST_LOG\"",
    'case "$1 $2" in',
    '  "compose version") echo "Docker Compose version v9.9.9"; exit 0 ;;',
    '  "load --input") echo "Loaded image: dummy"; exit 0 ;;',
    '  "image inspect") exit 0 ;;',
    '  "inspect --format") echo "healthy"; exit 0 ;;',
    '  "compose -p")',
    '    case "$6" in',
    '      ps) echo "NAME  STATUS"; exit 0 ;;',
    '      down) exit 0 ;;',
    '      up) exit 0 ;;',
    '    esac',
    '    exit 0 ;;',
    '  "rm -f") exit 0 ;;',
    '  "volume ls") echo "beecodeai-test_postgres-data"; exit 0 ;;',
    'esac',
    'exit 0',
    '',
  ]
  writeFileSync(docker, lines.join('\n'))
  chmodSync(docker, 0o755)
  return { log, bin }
}

function dockerEnv(docker, extra) {
  return {
    ...process.env,
    PATH: docker.bin + ':' + process.env.PATH,
    BEECODEAI_DEPLOY_SKIP_ELEVATION: '1',
    DOCKER_TEST_LOG: docker.log,
    ...extra,
  }
}

function calls(docker) {
  return existsSync(docker.log) ? readFileSync(docker.log, 'utf8') : ''
}

function writePackage(root, buildIds) {
  const pkg = join(root, 'pkg')
  mkdirSync(join(pkg, 'images'), { recursive: true })
  writeFileSync(join(pkg, 'server.docker'), 'server-image')
  writeFileSync(join(pkg, 'images', 'postgres17.docker'), 'postgres-image')
  writeFileSync(join(pkg, 'images', 'meilisearch.docker'), 'meili-image')
  for (const id of buildIds) {
    addBuild(pkg, id)
  }
  copyFileSync(script, join(pkg, 'deploy.sh'))
  chmodSync(join(pkg, 'deploy.sh'), 0o755)
  return pkg
}

function addBuild(pkg, id) {
  const dir = join(pkg, 'server-artifacts', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'metadata.json'),
    JSON.stringify({ schemaVersion: 1, buildId: id, targets: [] }) + '\n',
  )
  writeFileSync(join(dir, 'beecodeai-linux-x64.tar.gz'), 'package-' + id)
}

function run(pkg, args, env) {
  return spawnSync(join(pkg, 'deploy.sh'), args, { encoding: 'utf8', env })
}

function baseArgs(root) {
  return [
    '--deployment',
    'test',
    '--port',
    port,
    '--public-url',
    'http://127.0.0.1:' + port,
    '--data-dir',
    join(root, 'data'),
  ]
}

function stateValues(root) {
  const text = readFileSync(join(root, 'data', 'deploy.test.env'), 'utf8')
  const values = {}
  for (const line of text.split('\n')) {
    const index = line.indexOf('=')
    if (index > 0) values[line.slice(0, index)] = line.slice(index + 1)
  }
  return values
}

test('installs PostgreSQL, Meilisearch and the Server from bundled images', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])

  const result = run(pkg, ['install', ...baseArgs(root)], dockerEnv(docker, {}))
  assert.equal(result.status, 0, result.stderr)

  const statePath = join(root, 'data', 'deploy.test.env')
  assert.equal(statSync(statePath).mode & 0o777, 0o600)
  const values = stateValues(root)
  assert.equal(values.DEPLOYMENT, 'test')
  assert.equal(values.PORT, port)
  assert.equal(values.PUBLIC_URL, 'http://127.0.0.1:' + port)
  assert.equal(values.SERVER_BUILD_ID, buildIdA)
  assert.match(values.BOOTSTRAP_CODE, /^[A-Za-z0-9]{8}$/)
  assert.ok((values.DB_PASSWORD || '').length >= 32)
  assert.ok((values.MEILI_MASTER_KEY || '').length >= 32)

  const composePath = join(root, 'data', 'compose.test.yaml')
  assert.equal(statSync(composePath).mode & 0o777, 0o600)
  const compose = readFileSync(composePath, 'utf8')
  assert.match(compose, new RegExp('image: beecodeai-server:' + buildIdA))
  assert.match(compose, /image: postgres:17\.11-bookworm/)
  assert.match(compose, /image: getmeili\/meilisearch:v1\.53\.1/)
  assert.match(compose, /pull_policy: never/)
  assert.match(compose, /BEECODEAI_SERVER_ARTIFACTS_DIR: \/var\/lib\/beecodeai-server\/artifacts/)
  assert.match(compose, /BEECODEAI_SERVER_DEPLOYMENT: "test"/)
  assert.match(compose, /:\/var\/lib\/beecodeai-server\/artifacts:ro/)
  assert.match(compose, /container_name: beecodeai-server-test/)
  assert.match(compose, /container_name: beecodeai-postgres-test/)

  const artifact = join(root, 'data', 'server-artifacts', buildIdA, 'metadata.json')
  assert.ok(existsSync(artifact))
  assert.equal(JSON.parse(readFileSync(artifact, 'utf8')).buildId, buildIdA)
  assert.ok(existsSync(join(root, 'data', 'server-artifacts', buildIdA, 'beecodeai-linux-x64.tar.gz')))

  const log = calls(docker)
  assert.match(log, /load --input [^\n]*server\.docker/)
  assert.match(log, /load --input [^\n]*images\/postgres17\.docker/)
  assert.match(log, /load --input [^\n]*images\/meilisearch\.docker/)
  assert.match(log, /compose -p beecodeai-test -f [^\n]* up -d/)
  assert.doesNotMatch(log, / pull /)
  assert.doesNotMatch(log, / down/)
  assert.match(result.stdout, /BeeCodeAI Server is ready\./)
  assert.match(result.stdout, /Bootstrap code: [A-Za-z0-9]{8}/)
})

test('re-running without an action upgrades and keeps existing artifacts', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])

  assert.equal(run(pkg, ['install', ...baseArgs(root)], dockerEnv(docker, {})).status, 0)

  addBuild(pkg, buildIdB)
  const upgrade = run(pkg, baseArgs(root), dockerEnv(docker, {}))
  assert.equal(upgrade.status, 0, upgrade.stderr)
  assert.match(upgrade.stdout, new RegExp('Upgraded to ' + buildIdB))

  assert.equal(stateValues(root).SERVER_BUILD_ID, buildIdB)
  assert.ok(existsSync(join(root, 'data', 'server-artifacts', buildIdA, 'metadata.json')))
  assert.ok(existsSync(join(root, 'data', 'server-artifacts', buildIdB, 'metadata.json')))

  const log = calls(docker)
  assert.doesNotMatch(log, / down/)
  const compose = readFileSync(join(root, 'data', 'compose.test.yaml'), 'utf8')
  assert.match(compose, new RegExp('image: beecodeai-server:' + buildIdB))
})

test('uninstall removes containers but keeps volumes and artifacts', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])

  assert.equal(run(pkg, ['install', ...baseArgs(root)], dockerEnv(docker, {})).status, 0)
  const uninstall = run(pkg, ['uninstall', ...baseArgs(root)], dockerEnv(docker, {}))
  assert.equal(uninstall.status, 0, uninstall.stderr)

  const log = calls(docker)
  assert.match(log, /compose -p beecodeai-test -f [^\n]* down/)
  assert.doesNotMatch(log, / down -v/)
  assert.doesNotMatch(log, / volume rm/)
  assert.ok(existsSync(join(root, 'data', 'deploy.test.env')))
  assert.ok(existsSync(join(root, 'data', 'server-artifacts', buildIdA, 'metadata.json')))
})

test('status reports the deployment and server health', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])

  assert.equal(run(pkg, ['install', ...baseArgs(root)], dockerEnv(docker, {})).status, 0)
  const status = run(pkg, ['status', ...baseArgs(root)], dockerEnv(docker, {}))
  assert.equal(status.status, 0, status.stderr)
  assert.match(status.stdout, /Deployment: {5}test/)
  assert.match(status.stdout, new RegExp('Server version: ' + buildIdA))
  assert.match(status.stdout, /Server health: {2}healthy/)
})

test('skip-meilisearch installs without the Meilisearch service', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])

  const args = ['install', ...baseArgs(root), '--skip-meilisearch']
  const result = run(pkg, args, dockerEnv(docker, {}))
  assert.equal(result.status, 0, result.stderr)
  const compose = readFileSync(join(root, 'data', 'compose.test.yaml'), 'utf8')
  assert.doesNotMatch(compose, /meilisearch:/)
  assert.doesNotMatch(compose, /BEECODEAI_SERVER_MEILISEARCH/)
  assert.doesNotMatch(calls(docker), /images\/meilisearch\.docker/)
})

test('fails when the package has no valid server-artifacts build', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = join(root, 'pkg')
  mkdirSync(join(pkg, 'images'), { recursive: true })
  const mismatched = join(pkg, 'server-artifacts', buildIdA)
  mkdirSync(mismatched, { recursive: true })
  writeFileSync(
    join(mismatched, 'metadata.json'),
    JSON.stringify({ schemaVersion: 1, buildId: 'different-build-id' }) + '\n',
  )
  writeFileSync(join(pkg, 'server.docker'), 'server-image')
  writeFileSync(join(pkg, 'images', 'postgres17.docker'), 'postgres-image')
  writeFileSync(join(pkg, 'images', 'meilisearch.docker'), 'meili-image')
  copyFileSync(script, join(pkg, 'deploy.sh'))
  chmodSync(join(pkg, 'deploy.sh'), 0o755)

  const result = run(pkg, ['install', ...baseArgs(root)], dockerEnv(docker, {}))
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /no valid server-artifacts/)
  assert.doesNotMatch(calls(docker), / up -d/)
})

test('rejects an invalid deployment name before touching Docker', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])

  const result = run(pkg, ['install', '--deployment', 'Bad Name'], dockerEnv(docker, {}))
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /invalid --deployment/)
  assert.equal(calls(docker), '')
})

test('prints usage for --help without Docker', () => {
  const result = spawnSync(script, ['--help'], {
    encoding: 'utf8',
    env: { ...process.env, BEECODEAI_DEPLOY_SKIP_ELEVATION: '1' },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /deploy\.sh \[install\|upgrade\|status\|uninstall\]/)
})
