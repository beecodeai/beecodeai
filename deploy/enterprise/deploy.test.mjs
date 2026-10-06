import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

const script = resolve('deploy/enterprise/deploy.sh')
const buildIdA = '20260917120000-0123456789ab'
const buildIdB = '20260917130000-abcdefabcdef'
const port = '19931'

const FAKE_DOCKER_SCRIPT = `#!/bin/sh
echo "$*" >> "$DOCKER_TEST_LOG"
STATE="$DOCKER_TEST_STATE"
VOLS="$STATE/volumes"
CTRS="$STATE/containers"
mkdir -p "$VOLS" "$CTRS"
arg1="$1"
arg2="$2"

if [ "$arg1" = "compose" ] && [ "$arg2" = "version" ]; then
  echo "Docker Compose version v9.9.9"
  exit 0
fi
if [ "$arg1" = "load" ]; then
  echo "Loaded image: dummy"
  exit 0
fi
if [ "$arg1" = "image" ]; then
  exit 0
fi
if [ "$arg1" = "compose" ]; then
  shift
  sub=""
  file=""
  while [ $# -gt 0 ]; do
    case "$1" in
      -f) file="$2"; shift 2 ;;
      -p) shift 2 ;;
      ps|down|up|stop) sub="$1"; break ;;
      *) shift ;;
    esac
  done
  case "$sub" in
    ps) echo "NAME  STATUS" ;;
    down)
      rm -rf "$CTRS"
      mkdir -p "$CTRS"
      ;;
    up)
      mkdir -p "$CTRS"
      cname=$(awk '/container_name: beecodeai-server-/{print $2; exit}' "$file")
      attach=$(awk '/^  server-attachments:$/{f=1;next} f && /name:/{print $2; exit}' "$file")
      if [ -n "$cname" ]; then printf '%s' "$attach" > "$CTRS/$cname"; fi
      echo "beecodeai-dummy"
      ;;
    stop) : ;;
  esac
  exit 0
fi
if [ "$arg1" = "volume" ]; then
  shift
  cmd="$1"
  shift
  case "$cmd" in
    create)
      name="$1"
      if [ -f "$STATE/fail-create-$name" ]; then
        echo "Error response from daemon: simulated create failure" >&2
        exit 1
      fi
      mkdir -p "$VOLS/$name/_data"
      ;;
    inspect)
      fmt=""
      name=""
      while [ $# -gt 0 ]; do
        case "$1" in
          --format) fmt="$2"; shift 2 ;;
          *) name="$1"; shift ;;
        esac
      done
      if [ ! -d "$VOLS/$name" ]; then
        echo "Error: No such volume: $name" >&2
        exit 1
      fi
      if [ "$fmt" = "{{.Mountpoint}}" ]; then
        echo "$VOLS/$name/_data"
      fi
      ;;
    rm)
      for name in "$@"; do
        case "$name" in -*) continue ;; esac
        rm -rf "$VOLS/$name"
      done
      ;;
    ls)
      for d in "$VOLS"/*; do
        if [ -d "$d" ]; then basename "$d"; fi
      done
      ;;
  esac
  exit 0
fi
if [ "$arg1" = "inspect" ]; then
  fmt=""
  name=""
  if [ "$arg2" = "--format" ]; then
    fmt="$3"
    shift 3
    name="$1"
  else
    name="$2"
  fi
  if [ ! -e "$CTRS/$name" ]; then
    echo "Error: No such object: $name" >&2
    exit 1
  fi
  case "$fmt" in
    *Health.Status*) echo "healthy" ;;
    *Mounts*) cat "$CTRS/$name" ;;
  esac
  exit 0
fi
if [ "$arg1" = "rm" ]; then
  for name in "$@"; do
    case "$name" in -*) continue ;; esac
    rm -rf "$CTRS/$name"
  done
  exit 0
fi
if [ "$arg1" = "stop" ]; then
  exit 0
fi
exit 0`

function fakeDocker(root) {
  const state = join(root, 'fake-docker')
  const log = join(root, 'docker.log')
  const bin = join(root, 'bin')
  mkdirSync(join(state, 'volumes'), { recursive: true })
  mkdirSync(join(state, 'containers'), { recursive: true })
  mkdirSync(bin, { recursive: true })
  const docker = join(bin, 'docker')
  writeFileSync(docker, FAKE_DOCKER_SCRIPT)
  chmodSync(docker, 0o755)
  return { log, bin, state }
}

function fakeVolumes(root) {
  return join(root, 'fake-docker', 'volumes')
}

function volumeDir(root, name) {
  return join(fakeVolumes(root), name, '_data')
}

function volumeExists(root, name) {
  return existsSync(join(fakeVolumes(root), name))
}

function seedVolume(root, name, files) {
  const dir = volumeDir(root, name)
  mkdirSync(dir, { recursive: true })
  for (const [relative, content] of Object.entries(files)) {
    const target = join(dir, relative)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
}

function removeVolume(root, name) {
  rmSync(join(fakeVolumes(root), name), { recursive: true, force: true })
}

function removeServerContainer(root, name) {
  rmSync(join(root, 'fake-docker', 'containers', name), { force: true })
}

function volumeStats(root, name) {
  const dir = volumeDir(root, name)
  let count = 0
  let bytes = 0
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        count += 1
        bytes += statSync(full).size
      }
    }
  }
  if (existsSync(dir)) walk(dir)
  return { count, bytes }
}

function dockerEnv(docker, extra) {
  return {
    ...process.env,
    PATH: docker.bin + ':' + process.env.PATH,
    BEECODEAI_DEPLOY_SKIP_ELEVATION: '1',
    BEECODEAI_DEPLOY_BACKUP_STATUS_DIR: join(tmpdir(), 'beecodeai-deploy-test-backup-status'),
    DOCKER_TEST_LOG: docker.log,
    DOCKER_TEST_STATE: docker.state,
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

const externalDeployment = 'ext'
const externalPort = '19932'

function writeExternalEnv(root, values, name = 'external.env') {
  const path = join(root, name)
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`)
  writeFileSync(path, lines.join(String.fromCharCode(10)) + String.fromCharCode(10))
  chmodSync(path, 0o600)
  return path
}

function externalArgs(root, envFile, extra = []) {
  return [
    '--deployment',
    externalDeployment,
    '--port',
    externalPort,
    '--public-url',
    'http://127.0.0.1:' + externalPort,
    '--data-dir',
    join(root, 'data'),
    '--external-env-file',
    envFile,
    ...extra,
  ]
}

function externalState(root) {
  return parseEnv(readFileSync(join(root, 'data', 'deploy.env'), 'utf8'))
}

function externalCompose(root) {
  return readFileSync(join(root, 'data', 'docker-compose.yaml'), 'utf8')
}

function parseEnv(text) {
  const values = {}
  for (const line of text.split(String.fromCharCode(10))) {
    const index = line.indexOf('=')
    if (index > 0) values[line.slice(0, index)] = line.slice(index + 1)
  }
  return values
}

function serverEnvKeySet(compose) {
  const lines = compose.split(String.fromCharCode(10))
  const start = lines.findIndex((line) => line.includes('container_name: beecodeai-server-'))
  const keys = []
  let inEnvironment = false
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]
    if (/^    environment:$/.test(line)) {
      inEnvironment = true
      continue
    }
    if (!inEnvironment) continue
    const match = /^      ([A-Z0-9_]+):/.exec(line)
    if (match) {
      keys.push(match[1])
      continue
    }
    if (/^    \S/.test(line) || /^  \S/.test(line)) break
  }
  return keys.sort()
}

function loggedLine(log, ...parts) {
  return log
    .split(String.fromCharCode(10))
    .some((line) => parts.every((part) => line.includes(part)))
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
  const text = readFileSync(join(root, 'data', 'deploy.env'), 'utf8')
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

  const statePath = join(root, 'data', 'deploy.env')
  assert.equal(statSync(statePath).mode & 0o777, 0o600)
  const values = stateValues(root)
  assert.equal(values.DEPLOYMENT, 'test')
  assert.equal(values.PORT, port)
  assert.equal(values.PUBLIC_URL, 'http://127.0.0.1:' + port)
  assert.equal(values.SERVER_BUILD_ID, buildIdA)
  assert.match(values.BOOTSTRAP_CODE, /^[A-Za-z0-9]{8}$/)
  assert.ok((values.DB_PASSWORD || '').length >= 32)
  assert.ok((values.MEILI_MASTER_KEY || '').length >= 32)
  assert.match(values.SECRET_KEY, /^[0-9a-f]{64}$/)

  const composePath = join(root, 'data', 'docker-compose.yaml')
  assert.equal(statSync(composePath).mode & 0o777, 0o600)
  const compose = readFileSync(composePath, 'utf8')
  assert.match(compose, new RegExp('image: beecodeai-server:' + buildIdA))
  assert.match(compose, /image: postgres:17\.11-bookworm/)
  assert.match(compose, /image: getmeili\/meilisearch:v1\.53\.1/)
  assert.match(compose, /pull_policy: never/)
  assert.match(compose, /BEECODEAI_SERVER_ARTIFACTS_DIR: \/var\/lib\/beecodeai-server\/artifacts/)
  assert.match(compose, /BEECODEAI_SERVER_DEPLOYMENT: "test"/)
  assert.match(compose, /:\/var\/lib\/beecodeai-server\/artifacts:ro/)
  assert.match(
    compose,
    /BEECODEAI_SERVER_BACKUP_STATUS_DIR: \/var\/lib\/beecodeai-backup\/status/,
  )
  assert.match(compose, /:\/var\/lib\/beecodeai-backup\/status:ro/)
  assert.match(compose, /container_name: beecodeai-server-test/)
  assert.match(compose, /container_name: beecodeai-postgres-test/)
  assert.match(compose, /^name: beecodeai-test$/m)
  assert.match(compose, /name: beecodeai-test-server-attachments/)
  assert.match(compose, /name: beecodeai-test_postgres-data/)
  assert.match(compose, /name: beecodeai-test_meilisearch-data/)
  assert.match(compose, /name: beecodeai-test_default/)

  const artifact = join(root, 'data', 'server-artifacts', buildIdA, 'metadata.json')
  assert.ok(existsSync(artifact))
  assert.equal(JSON.parse(readFileSync(artifact, 'utf8')).buildId, buildIdA)
  assert.ok(existsSync(join(root, 'data', 'server-artifacts', buildIdA, 'beecodeai-linux-x64.tar.gz')))

  const log = calls(docker)
  assert.match(log, /load --input [^\n]*server\.docker/)
  assert.match(log, /load --input [^\n]*images\/postgres17\.docker/)
  assert.match(log, /load --input [^\n]*images\/meilisearch\.docker/)
  assert.match(log, /compose -f [^\n]* up -d/)
  assert.doesNotMatch(log, /compose -p/)
  assert.doesNotMatch(log, / pull /)
  assert.doesNotMatch(log, / down/)
  assert.match(result.stdout, /艺爪编程服务器已就绪/)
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
  const compose = readFileSync(join(root, 'data', 'docker-compose.yaml'), 'utf8')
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
  assert.match(log, /compose -f [^\n]* down/)
  assert.doesNotMatch(log, / down -v/)
  assert.doesNotMatch(log, / volume rm/)
  assert.ok(existsSync(join(root, 'data', 'deploy.env')))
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
  const compose = readFileSync(join(root, 'data', 'docker-compose.yaml'), 'utf8')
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

test('external mode reuses PostgreSQL and Meilisearch without local dependency services', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])
  const envFile = writeExternalEnv(root, {
    BEECODEAI_SERVER_DATABASE_URL: 'postgresql://app:TEST_ONLY_FAKE_pw@db:5432/beecodeai',
    BEECODEAI_SERVER_MEILISEARCH_URL: 'http://meili:7700',
    BEECODEAI_SERVER_MEILISEARCH_API_KEY: 'master$key',
    BEECODEAI_SERVER_MEILISEARCH_INDEX: 'tasks_ext',
  })

  const result = run(
    pkg,
    ['install', ...externalArgs(root, envFile, ['--external-network', 'shared'])],
    dockerEnv(docker, {}),
  )
  assert.equal(result.status, 0, result.stderr)

  const state = externalState(root)
  assert.equal(state.EXTERNAL_DEPS, '1')
  assert.equal(state.EXTERNAL_NETWORK, 'shared')
  assert.equal(state.EXTERNAL_ENV_FILE, join(root, 'data', 'external.env'))
  assert.equal(state.DB_PASSWORD, '')
  assert.equal(state.MEILI_MASTER_KEY, '')

  const copied = join(root, 'data', 'external.env')
  assert.equal(statSync(copied).mode & 0o777, 0o600)
  assert.equal(readFileSync(copied, 'utf8'), readFileSync(envFile, 'utf8'))

  const compose = externalCompose(root)
  assert.ok(!/^  postgres:$/m.test(compose))
  assert.ok(!/^  meilisearch:$/m.test(compose))
  assert.ok(!compose.includes('postgres-data'))
  assert.ok(!compose.includes('meilisearch-data'))
  assert.ok(!compose.includes('depends_on'))
  assert.ok(compose.includes('container_name: beecodeai-server-ext'))
  assert.ok(compose.includes('external: true'))
  assert.ok(compose.includes('name: shared'))
  assert.ok(compose.includes("BEECODEAI_SERVER_DEPLOYMENT: 'ext'"))
  assert.ok(
    compose.includes(
      "BEECODEAI_SERVER_DATABASE_URL: 'postgresql://app:TEST_ONLY_FAKE_pw@db:5432/beecodeai'",
    ),
  )
  assert.ok(compose.includes("BEECODEAI_SERVER_MEILISEARCH_URL: 'http://meili:7700'"))

  const log = calls(docker)
  assert.ok(loggedLine(log, 'load --input', 'server.docker'))
  assert.ok(!loggedLine(log, 'load --input', 'postgres17.docker'))
  assert.ok(!loggedLine(log, 'load --input', 'meilisearch.docker'))
  assert.ok(loggedLine(log, 'compose -f', 'up -d'))
  assert.ok(!log.includes(' pull '))
})

test('external mode without Meilisearch omits search settings and reports search disabled', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])
  const envFile = writeExternalEnv(root, {
    BEECODEAI_SERVER_DATABASE_URL: 'postgresql://app:TEST_ONLY_FAKE_pw@db:5432/beecodeai',
  })

  const result = run(pkg, ['install', ...externalArgs(root, envFile)], dockerEnv(docker, {}))
  assert.equal(result.status, 0, result.stderr)
  const compose = externalCompose(root)
  assert.ok(!compose.includes('BEECODEAI_SERVER_MEILISEARCH'))
  assert.match(result.stdout, /Search: +disabled \(no external Meilisearch configured\)/)
})

test('external mode without --external-network uses the default compose network', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])
  const envFile = writeExternalEnv(root, {
    BEECODEAI_SERVER_DATABASE_URL: 'postgresql://app:TEST_ONLY_FAKE_pw@db:5432/beecodeai',
  })

  const result = run(pkg, ['install', ...externalArgs(root, envFile)], dockerEnv(docker, {}))
  assert.equal(result.status, 0, result.stderr)
  const compose = externalCompose(root)
  assert.ok(!compose.includes('external-deps'))
  assert.ok(!compose.includes('name: shared'))
  assert.ok(compose.includes('name: beecodeai-ext_default'))
  assert.equal(externalState(root).EXTERNAL_NETWORK, '')
})

test('external mode rejects invalid input before loading or starting any container', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])

  const noDb = writeExternalEnv(root, { BEECODEAI_SERVER_MEILISEARCH_URL: 'http://meili:7700' })
  const missing = run(pkg, ['install', ...externalArgs(root, noDb)], dockerEnv(docker, {}))
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /BEECODEAI_SERVER_DATABASE_URL/)

  const good = writeExternalEnv(root, {
    BEECODEAI_SERVER_DATABASE_URL: 'postgresql://app:TEST_ONLY_FAKE_pw@db:5432/beecodeai',
  })
  const conflict = run(
    pkg,
    ['install', ...externalArgs(root, good), '--skip-meilisearch'],
    dockerEnv(docker, {}),
  )
  assert.notEqual(conflict.status, 0)
  assert.match(conflict.stderr, /mutually exclusive/)

  const networkOnly = run(
    pkg,
    [
      'install',
      '--deployment',
      externalDeployment,
      '--port',
      externalPort,
      '--public-url',
      'http://127.0.0.1:' + externalPort,
      '--data-dir',
      join(root, 'data'),
      '--external-network',
      'shared',
    ],
    dockerEnv(docker, {}),
  )
  assert.notEqual(networkOnly.status, 0)
  assert.match(networkOnly.stderr, /--external-network requires/)

  const badScheme = writeExternalEnv(root, { BEECODEAI_SERVER_DATABASE_URL: 'mysql://app@db/x' })
  const scheme = run(pkg, ['install', ...externalArgs(root, badScheme)], dockerEnv(docker, {}))
  assert.notEqual(scheme.status, 0)
  assert.match(scheme.stderr, /postgres/)

  const log = calls(docker)
  assert.ok(!loggedLine(log, 'load --input'))
  assert.ok(!loggedLine(log, 'up -d'))
})

test('external mode cannot be selected for an installed bundled deployment', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])
  assert.equal(run(pkg, ['install', ...baseArgs(root)], dockerEnv(docker, {})).status, 0)
  const before = calls(docker)

  const envFile = writeExternalEnv(root, {
    BEECODEAI_SERVER_DATABASE_URL: 'postgresql://app:TEST_ONLY_FAKE_pw@db:5432/beecodeai',
  })
  const result = run(
    pkg,
    ['upgrade', ...baseArgs(root), '--external-env-file', envFile],
    dockerEnv(docker, {}),
  )
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /cannot switch an installed bundled deployment/)
  assert.equal(calls(docker), before)
})

test('upgrade of an external deployment keeps external config and loads no dependency image', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])
  const envFile = writeExternalEnv(root, {
    BEECODEAI_SERVER_DATABASE_URL: 'postgresql://app:TEST_ONLY_FAKE_pw@db:5432/beecodeai',
    BEECODEAI_SERVER_MEILISEARCH_URL: 'http://meili:7700',
    BEECODEAI_SERVER_MEILISEARCH_API_KEY: 'key',
    BEECODEAI_SERVER_MEILISEARCH_INDEX: 'tasks_ext',
  })
  assert.equal(
    run(
      pkg,
      ['install', ...externalArgs(root, envFile, ['--external-network', 'shared'])],
      dockerEnv(docker, {}),
    ).status,
    0,
  )

  addBuild(pkg, buildIdB)
  const upgrade = run(pkg, ['upgrade', ...externalArgs(root, envFile)], dockerEnv(docker, {}))
  assert.equal(upgrade.status, 0, upgrade.stderr)
  assert.match(upgrade.stdout, new RegExp('Upgraded to ' + buildIdB))
  assert.equal(externalState(root).SERVER_BUILD_ID, buildIdB)
  const compose = externalCompose(root)
  assert.ok(compose.includes('image: beecodeai-server:' + buildIdB))
  assert.ok(
    compose.includes("BEECODEAI_SERVER_DATABASE_URL: 'postgresql://app:TEST_ONLY_FAKE_pw@db:5432/beecodeai'"),
  )
  assert.ok(!compose.includes('postgres-data'))
  const log = calls(docker)
  assert.ok(!loggedLine(log, 'load --input', 'postgres17.docker'))
  assert.ok(!loggedLine(log, 'load --input', 'meilisearch.docker'))
})

test('uninstall of an external deployment only removes its Server container', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])
  const envFile = writeExternalEnv(root, {
    BEECODEAI_SERVER_DATABASE_URL: 'postgresql://app:TEST_ONLY_FAKE_pw@db:5432/beecodeai',
  })
  assert.equal(
    run(
      pkg,
      ['install', ...externalArgs(root, envFile, ['--external-network', 'shared'])],
      dockerEnv(docker, {}),
    ).status,
    0,
  )

  const uninstall = run(
    pkg,
    ['uninstall', ...externalArgs(root, envFile, ['--external-network', 'shared'])],
    dockerEnv(docker, {}),
  )
  assert.equal(uninstall.status, 0, uninstall.stderr)
  const log = calls(docker)
  assert.ok(loggedLine(log, 'compose -f', 'down'))
  assert.ok(loggedLine(log, 'rm -f', 'beecodeai-server-ext'))
  assert.ok(!loggedLine(log, 'rm -f', 'beecodeai-postgres'))
  assert.ok(!loggedLine(log, 'rm -f', 'beecodeai-meilisearch'))
  assert.ok(!log.includes('volume rm'))
  assert.ok(!log.includes('down -v'))
  assert.ok(existsSync(join(root, 'data', 'deploy.env')))
})

test('status of an external deployment reports dependencies without secrets', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])
  const envFile = writeExternalEnv(root, {
    BEECODEAI_SERVER_DATABASE_URL: 'postgresql://app:TEST_ONLY_FAKE_pw@db:5432/beecodeai',
    BEECODEAI_SERVER_MEILISEARCH_URL: 'http://meili:7700',
    BEECODEAI_SERVER_MEILISEARCH_API_KEY: 'meilik3y',
    BEECODEAI_SERVER_MEILISEARCH_INDEX: 'tasks_ext',
  })
  assert.equal(run(pkg, ['install', ...externalArgs(root, envFile)], dockerEnv(docker, {})).status, 0)

  const status = run(pkg, ['status', ...externalArgs(root, envFile)], dockerEnv(docker, {}))
  assert.equal(status.status, 0, status.stderr)
  assert.match(status.stdout, /Dependencies: +external \(PostgreSQL, Meilisearch\)/)
  assert.ok(!status.stdout.includes('secr3t'))
  assert.ok(!status.stdout.includes('meilik3y'))
})

test('bundled and external Server services expose the same environment keys', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])

  const bundledDir = join(root, 'data-bundled')
  const bundledArgs = [
    '--deployment',
    'test',
    '--port',
    port,
    '--public-url',
    'http://127.0.0.1:' + port,
    '--data-dir',
    bundledDir,
  ]
  assert.equal(run(pkg, ['install', ...bundledArgs], dockerEnv(docker, {})).status, 0)
  const bundled = readFileSync(join(bundledDir, 'docker-compose.yaml'), 'utf8')

  const envFile = writeExternalEnv(root, {
    BEECODEAI_SERVER_DATABASE_URL: 'postgresql://app:TEST_ONLY_FAKE_pw@db:5432/beecodeai',
    BEECODEAI_SERVER_MEILISEARCH_URL: 'http://meili:7700',
    BEECODEAI_SERVER_MEILISEARCH_API_KEY: 'key',
    BEECODEAI_SERVER_MEILISEARCH_INDEX: 'tasks',
  })
  const externalDir = join(root, 'data-external')
  const externalInstallArgs = [
    '--deployment',
    externalDeployment,
    '--port',
    externalPort,
    '--public-url',
    'http://127.0.0.1:' + externalPort,
    '--data-dir',
    externalDir,
    '--external-env-file',
    envFile,
  ]
  assert.equal(run(pkg, ['install', ...externalInstallArgs], dockerEnv(docker, {})).status, 0)
  const external = readFileSync(join(externalDir, 'docker-compose.yaml'), 'utf8')

  assert.deepEqual(serverEnvKeySet(external), serverEnvKeySet(bundled))
})

test('rejects legacy deployment file naming instead of reinstalling', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(dataDir, 'deploy.test.env'), `DEPLOYMENT=test${String.fromCharCode(10)}`)

  const result = run(pkg, ['install', ...baseArgs(root)], dockerEnv(docker, {}))
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /legacy deployment file found/)
  assert.equal(calls(docker), '')
})

test('external env forwards non-protected BEECODEAI_SERVER_* keys and keeps them on upgrade', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])
  const envFile = writeExternalEnv(root, {
    BEECODEAI_SERVER_DATABASE_URL: 'postgresql://app:TEST_ONLY_FAKE_pw@db:5432/beecodeai',
    BEECODEAI_SERVER_DATABASE_POOL_MAX: '20',
    BEECODEAI_SERVER_TASK_TTL: '0',
    BEECODEAI_SERVER_DEPLOYMENT: 'hack',
    OTHER: '1',
  })

  const result = run(pkg, ['install', ...externalArgs(root, envFile)], dockerEnv(docker, {}))
  assert.equal(result.status, 0, result.stderr)
  const secretBefore = externalState(root).SECRET_KEY
  assert.match(secretBefore, /^[0-9a-f]{64}$/)

  const compose = externalCompose(root)
  assert.ok(compose.includes("BEECODEAI_SERVER_DATABASE_POOL_MAX: '20'"))
  assert.ok(compose.includes("BEECODEAI_SERVER_TASK_TTL: '0'"))
  assert.ok(compose.includes("BEECODEAI_SERVER_DEPLOYMENT: 'ext'"))
  assert.ok(!compose.includes('hack'))
  assert.ok(!compose.includes('OTHER'))
  assert.match(result.stderr, /ignoring protected key BEECODEAI_SERVER_DEPLOYMENT/)

  addBuild(pkg, buildIdB)
  const upgrade = run(
    pkg,
    [
      'upgrade',
      '--deployment',
      externalDeployment,
      '--port',
      externalPort,
      '--public-url',
      'http://127.0.0.1:' + externalPort,
      '--data-dir',
      join(root, 'data'),
    ],
    dockerEnv(docker, {}),
  )
  assert.equal(upgrade.status, 0, upgrade.stderr)
  const upgraded = externalCompose(root)
  assert.ok(upgraded.includes("BEECODEAI_SERVER_DATABASE_POOL_MAX: '20'"))
  assert.ok(upgraded.includes("BEECODEAI_SERVER_TASK_TTL: '0'"))
  assert.equal(externalState(root).SECRET_KEY, secretBefore)
})

test('upgrade generates a missing SECRET_KEY for a legacy deploy.env', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])
  const envFile = writeExternalEnv(root, {
    BEECODEAI_SERVER_DATABASE_URL: 'postgresql://app:TEST_ONLY_FAKE_pw@db:5432/beecodeai',
    BEECODEAI_SERVER_MEILISEARCH_URL: 'http://meili:7700',
    BEECODEAI_SERVER_MEILISEARCH_API_KEY: 'key',
    BEECODEAI_SERVER_MEILISEARCH_INDEX: 'tasks',
  })
  const args = externalArgs(root, envFile)
  assert.equal(run(pkg, ['install', ...args], dockerEnv(docker, {})).status, 0)

  // 模拟旧部署：deploy.env 里没有 SECRET_KEY（升级必须为空才生成）。
  const statePath = join(root, 'data', 'deploy.env')
  const stripped = readFileSync(statePath, 'utf8')
    .split(String.fromCharCode(10))
    .filter((line) => !line.startsWith('SECRET_KEY='))
    .join(String.fromCharCode(10))
  writeFileSync(statePath, stripped)

  addBuild(pkg, buildIdB)
  assert.equal(run(pkg, ['upgrade', ...args], dockerEnv(docker, {})).status, 0)
  assert.match(externalState(root).SECRET_KEY, /^[0-9a-f]{64}$/)
  assert.ok(externalCompose(root).includes('BEECODEAI_SERVER_SECRET_KEY'))
})

test('install rejects a non-empty data directory before touching Docker', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(dataDir, 'leftover.txt'), 'x')

  const result = run(pkg, ['install', ...baseArgs(root)], dockerEnv(docker, {}))
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /is not empty/)
  assert.equal(calls(docker), '')
})

test('install fails when only the generic legacy attachment volume exists', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])
  seedVolume(root, 'beecodeai-server-attachments', { 'a.txt': 'hello' })

  const result = run(pkg, ['install', ...baseArgs(root)], dockerEnv(docker, {}))
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /--attachment-volume beecodeai-server-attachments/)
})

test('upgrade migrates the legacy attachment volume to the fixed name', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])
  assert.equal(run(pkg, ['install', ...baseArgs(root)], dockerEnv(docker, {})).status, 0)

  const target = 'beecodeai-test-server-attachments'
  const legacy = 'beecodeai-test_server-attachments'
  removeVolume(root, target)
  removeServerContainer(root, 'beecodeai-server-test')
  seedVolume(root, legacy, { 'a.txt': 'hello', 'nested/b.bin': 'world!!' })
  const before = volumeStats(root, legacy)

  addBuild(pkg, buildIdB)
  const upgrade = run(pkg, baseArgs(root), dockerEnv(docker, {}))
  assert.equal(upgrade.status, 0, upgrade.stderr)
  assert.match(upgrade.stdout, /Migrating attachment volume/)
  assert.ok(volumeExists(root, target))
  assert.ok(!volumeExists(root, legacy))
  assert.deepEqual(volumeStats(root, target), before)
  assert.ok(!existsSync(join(root, 'data', '.attachment-migration')))
})

test('a failed attachment migration keeps the legacy volume and can resume', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])
  assert.equal(run(pkg, ['install', ...baseArgs(root)], dockerEnv(docker, {})).status, 0)

  const target = 'beecodeai-test-server-attachments'
  const legacy = 'beecodeai-test_server-attachments'
  removeVolume(root, target)
  removeServerContainer(root, 'beecodeai-server-test')
  seedVolume(root, legacy, { 'a.txt': 'hello', 'b.txt': 'world' })
  const before = volumeStats(root, legacy)

  writeFileSync(join(root, 'fake-docker', 'fail-create-' + target), '1')
  addBuild(pkg, buildIdB)
  const failed = run(pkg, baseArgs(root), dockerEnv(docker, {}))
  assert.notEqual(failed.status, 0)
  assert.ok(volumeExists(root, legacy))
  assert.ok(!volumeExists(root, target))
  assert.ok(existsSync(join(root, 'data', '.attachment-migration')))

  rmSync(join(root, 'fake-docker', 'fail-create-' + target), { force: true })
  const resumed = run(pkg, baseArgs(root), dockerEnv(docker, {}))
  assert.equal(resumed.status, 0, resumed.stderr)
  assert.ok(volumeExists(root, target))
  assert.ok(!volumeExists(root, legacy))
  assert.deepEqual(volumeStats(root, target), before)
  assert.ok(!existsSync(join(root, 'data', '.attachment-migration')))
})

test('--attachment-volume persists the chosen volume across upgrades', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-enterprise-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docker = fakeDocker(root)
  const pkg = writePackage(root, [buildIdA])
  const custom = 'beecodeai-test-custom-attachments'

  const install = run(
    pkg,
    ['install', ...baseArgs(root), '--attachment-volume', custom],
    dockerEnv(docker, {}),
  )
  assert.equal(install.status, 0, install.stderr)
  assert.equal(stateValues(root).ATTACHMENT_VOLUME, custom)
  assert.ok(volumeExists(root, custom))
  assert.match(
    readFileSync(join(root, 'data', 'docker-compose.yaml'), 'utf8'),
    new RegExp('name: ' + custom),
  )

  addBuild(pkg, buildIdB)
  const upgrade = run(pkg, baseArgs(root), dockerEnv(docker, {}))
  assert.equal(upgrade.status, 0, upgrade.stderr)
  assert.equal(stateValues(root).ATTACHMENT_VOLUME, custom)
  assert.ok(volumeExists(root, custom))
  assert.doesNotMatch(upgrade.stdout, /Migrating attachment volume/)
})

