import assert from 'node:assert/strict'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

const repo = process.cwd()
const buildIdA = '20261023120000-0123456789ab'
const buildIdB = '20261023130000-abcdefabcdef'
const buildIdC = '20261023110000-ffffffffffff'

const FAKE_DOCKER = String.raw`#!/bin/sh
echo "$*" >> "$DOCKER_TEST_LOG"
STATE="$DOCKER_TEST_STATE"
CTRS="$STATE/containers"
NETS="$STATE/networks"
VOLS="$STATE/volumes"
mkdir -p "$CTRS" "$NETS" "$VOLS"
a="$1"; b="$2"

if [ "$a" = "compose" ] && [ "$b" = "version" ]; then echo "Docker Compose version v2"; exit 0; fi
if [ "$a" = "info" ]; then exit 0; fi
if [ "$a" = "image" ]; then exit 0; fi
if [ "$a" = "load" ]; then exit 0; fi
if [ "$a" = "logs" ]; then exit 0; fi
if [ "$a" = "restart" ]; then
  echo "restart $2" >> "$STATE/restart.log"
  exit 0
fi
if [ "$a" = "run" ]; then
  stdin=""
  if [ ! -t 0 ]; then stdin=$(cat); fi
  case "$*" in
    *psql*)
      printf '%s' "$stdin" > "$STATE/last-sql"
      case "$stdin" in
        *"INSERT INTO login_source"*) touch "$STATE/oidc-row" ;;
        *"select 1 from login_source"*) [ -f "$STATE/oidc-row" ] && echo 1 ;;
      esac ;;
  esac
  exit 0
fi

if [ "$a" = "network" ]; then
  case "$b" in
    inspect)
      if [ "$3" = "-f" ]; then echo 0
      elif [ -d "$NETS/$3" ]; then exit 0
      else exit 1; fi ;;
    create) mkdir -p "$NETS/$3"; echo "$3" ;;
    rm) rmdir "$NETS/$3" 2>/dev/null || true ;;
  esac
  exit 0
fi

if [ "$a" = "volume" ]; then
  case "$b" in
    create) mkdir -p "$VOLS/$3" ;;
    inspect) [ -d "$VOLS/$3" ] || exit 1 ;;
    rm) for n in "$@"; do case "$n" in -*) ;; *) rm -rf "$VOLS/$n" ;; esac; done ;;
    ls) for d in "$VOLS"/*; do [ -d "$d" ] && basename "$d"; done ;;
  esac
  exit 0
fi

if [ "$a" = "compose" ]; then
  shift
  sub=""; files=""; envfile=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --env-file) envfile="$2"; shift 2 ;;
      -f) files="$files $2"; shift 2 ;;
      -p|--profile) shift 2 ;;
      up|down|ps) sub="$1"; break ;;
      *) shift ;;
    esac
  done
  dep=$(sed -n 's/^DEPLOYMENT=//p' "$envfile" | tail -1)
  case "$sub" in
    up)
      if [ "$(printenv DOCKER_TEST_FAIL_POSTGRES)" = "1" ]; then
        case "$files" in *postgres/compose.yaml*) exit 1 ;; esac
      fi
      for f in $files; do
        case "$f" in
          *server-image.yaml|*runtime.yaml)
            sed -n 's/^[[:space:]]*image:[[:space:]]*//p' "$f" > "$STATE/server-image"
            cp "$f" "$STATE/last-runtime.yaml"
            case "$f" in
              *server-image.yaml) cp "$STATE/server-image" "$STATE/image-server" ;;
              *postgres-runtime.yaml) cp "$STATE/server-image" "$STATE/image-postgres" ;;
              *meilisearch-runtime.yaml) cp "$STATE/server-image" "$STATE/image-meilisearch" ;;
              *gitea-runtime.yaml) cp "$STATE/server-image" "$STATE/image-gitea" ;;
            esac
            ;;
        esac
        sed -n 's/^[[:space:]]*container_name:[[:space:]]*//p' "$f" | while IFS= read -r c; do
          c=$(printf '%s' "$c" | sed "s/\${DEPLOYMENT}/$dep/g")
          [ -n "$c" ] && touch "$CTRS/$c"
        done
        sed -n 's/^[[:space:]]*- "\([^":]*\):.*/\1/p' "$f" | while IFS= read -r v; do
          case "$v" in
            postgres-data) v="beecodeai-$dep""_postgres-data" ;;
            meilisearch-data) v="beecodeai-$dep""_meilisearch-data" ;;
            *'$'*) continue ;;
          esac
          [ -n "$v" ] && mkdir -p "$VOLS/$v"
        done
      done
      echo "compose up" ;;
    down)
      for f in $files; do
        sed -n 's/^[[:space:]]*container_name:[[:space:]]*//p' "$f" | while IFS= read -r c; do
          c=$(printf '%s' "$c" | sed "s/\${DEPLOYMENT}/$dep/g")
          rm -f "$CTRS/$c"
        done
      done ;;
    ps) echo "NAME STATUS" ;;
  esac
  exit 0
fi

if [ "$a" = "inspect" ]; then
  if [ "$2" = "--format" ]; then fmt="$3"; name="$4"; else fmt=""; name="$2"; fi
  [ -e "$CTRS/$name" ] || exit 1
  case "$fmt" in
    *"Config.Image"*)
      case "$name" in
        *server*) img="$STATE/image-server" ;;
        *gitea*) img="$STATE/image-gitea" ;;
        *postgres*) img="$STATE/image-postgres" ;;
        *meilisearch*) img="$STATE/image-meilisearch" ;;
        *) img="" ;;
      esac
      [ -n "$img" ] && [ -f "$img" ] && cat "$img"
      exit 0 ;;
    *"State.Health"*)
      if [ "$(printenv DOCKER_TEST_SERVER_EXITED)" = "1" ]; then
        case "$name" in *server*) echo exited; exit 0 ;; esac
      fi
      echo healthy ;;
    *"State.Status"*) echo running ;;
    *) echo running ;;
  esac
  exit 0
fi

if [ "$a" = "exec" ]; then
  interactive=0
  for x in "$@"; do [ "$x" = "-i" ] && interactive=1; done
  sql=""
  [ "$interactive" = 1 ] && sql=$(cat)
  shift
  while [ $# -gt 0 ]; do case "$1" in -*) shift ;; *) break ;; esac; done
  cmd="$* $sql"
  case "$cmd" in
    *"gitea admin user list"*)
      [ -f "$STATE/gitea-admin" ] && echo "1 admin admin@localhost"
      exit 0 ;;
    *"gitea admin user create"*)
      echo "generated random password is 'adminpass123'"
      echo "New user 'admin' has been successfully created!"
      touch "$STATE/gitea-admin"
      exit 0 ;;
    *"gitea admin"*) exit 0 ;;
    *"hostname -i"*) echo "172.18.0.2"; exit 0 ;;
    *"pg_roles"*) [ "$(printenv DOCKER_TEST_ROLE_EXISTS)" = "1" ] && echo 1; exit 0 ;;
    *"pg_get_userbyid"*)
      owner=$(printenv DOCKER_TEST_DB_OWNER)
      [ -n "$owner" ] || owner=beecodeai
      echo "$owner"; exit 0 ;;
    *"pg_database"*) [ "$(printenv DOCKER_TEST_DB_EXISTS)" = "1" ] && echo 1; exit 0 ;;
    *"ALTER ROLE"*) touch "$STATE/password-reset"; exit 0 ;;
    *"CREATE ROLE"*) exit 0 ;;
    *"CREATE DATABASE"*) exit 0 ;;
    *"psql -h"*)
      if [ "$(printenv DOCKER_TEST_LOGIN_FAIL)" = "1" ] && [ ! -f "$STATE/password-reset" ]; then exit 1; fi
      exit 0 ;;
    *) exit 0 ;;
  esac
fi

if [ "$a" = "rm" ]; then
  for n in "$@"; do case "$n" in -*) ;; *) rm -f "$CTRS/$n" ;; esac; done
  exit 0
fi
exit 0
`

const FAKE_CURL = String.raw`#!/bin/sh
echo "$*" >> "$CURL_TEST_LOG"
url=""
for a in "$@"; do case "$a" in http*) url="$a" ;; esac; done
case "$url" in
  */api/v1/user) [ -f "$DOCKER_TEST_STATE/token-ok" ] && exit 0; exit 1 ;;
  */users/*/tokens) echo '{"sha1":"token123"}'; touch "$DOCKER_TEST_STATE/token-ok"; exit 0 ;;
  */runners/registration-token) echo '{"token":"runner123"}'; exit 0 ;;
esac
exit 0
`

const FAKE_TAILSCALE = String.raw`#!/bin/sh
echo '{"Self":{"DNSName":"test-host.tail1234.ts.net."}}'
`

function makeRuntime(root) {
  const state = join(root, 'fake-docker')
  const bin = join(root, 'bin')
  mkdirSync(join(state, 'containers'), { recursive: true })
  mkdirSync(join(state, 'networks'), { recursive: true })
  mkdirSync(join(state, 'volumes'), { recursive: true })
  mkdirSync(bin, { recursive: true })
  for (const [name, body] of [['docker', FAKE_DOCKER], ['curl', FAKE_CURL], ['tailscale', FAKE_TAILSCALE]]) {
    const file = join(bin, name)
    writeFileSync(file, body)
    chmodSync(file, 0o755)
  }
  return { state, bin, log: join(root, 'docker.log'), curlLog: join(root, 'curl.log') }
}

function writePackage(root, buildIds) {
  const pkg = join(root, 'pkg')
  mkdirSync(join(pkg, 'images'), { recursive: true })
  cpSync(join(repo, 'deploy', 'enterprise', 'components'), join(pkg, 'components'), { recursive: true })
  cpSync(join(repo, 'deploy', 'enterprise', 'deploy.sh'), join(pkg, 'deploy.sh'))
  chmodSync(join(pkg, 'deploy.sh'), 0o755)
  writeFileSync(join(pkg, 'server.docker'), 'server-image')
  for (const name of ['postgres17', 'meilisearch', 'gitea-1.27.3', 'act_runner-0.6.1', 'node-24-bookworm-slim']) {
    writeFileSync(join(pkg, 'images', name + '.docker'), name)
  }
  for (const id of buildIds) {
    const dir = join(pkg, 'server-artifacts', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'metadata.json'), JSON.stringify({ schemaVersion: 1, buildId: id, targets: [] }) + '\n')
    writeFileSync(join(dir, 'beecodeai-linux-x64.tar.gz'), 'package-' + id)
  }
  return pkg
}

function envFor(rt, extra = {}) {
  return {
    ...process.env,
    PATH: rt.bin + ':' + process.env.PATH,
    BEECODEAI_DEPLOY_SKIP_ELEVATION: '1',
    BEECODEAI_DEPLOY_BACKUP_STATUS_DIR: join(rt.state, 'backup-status'),
    DOCKER_TEST_STATE: rt.state,
    DOCKER_TEST_LOG: rt.log,
    CURL_TEST_LOG: rt.curlLog,
    ...extra,
  }
}

function run(pkg, args, env) {
  return spawnSync(join(pkg, 'deploy.sh'), args, {
    cwd: pkg,
    env,
    encoding: 'utf8',
    timeout: 60000,
  })
}

function readEnv(file, key) {
  if (!existsSync(file)) return ''
  let value = ''
  for (const rawLine of readFileSync(file, 'utf8').split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (line.startsWith(key + '=')) value = line.slice(key.length + 1)
  }
  return value
}

function manifest(root) {
  return join(root, 'data', 'deploy.env')
}

function log(rt) {
  return existsSync(rt.log) ? readFileSync(rt.log, 'utf8') : ''
}

function assertOk(result, label) {
  assert.equal(result.status, 0, label + '\nstdout:\n' + result.stdout + '\nstderr:\n' + result.stderr)
}

function base(root, deployment, extra = []) {
  return ['--deployment', deployment, '--data-dir', join(root, 'data'), '--public-url', 'http://127.0.0.1:19931', '--port', '19931', ...extra]
}

test('deploy.env merge preserves unknown keys/order and is atomic 0600', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-env-'))
  const file = join(root, 'deploy.env')
  writeFileSync(file, 'A=1\n# keep me\nUNKNOWN=x\nA=2\nB=old\n')
  chmodSync(file, 0o644)
  const script = '. ' + JSON.stringify(join(repo, 'deploy', 'enterprise', 'components', 'lib', 'common.sh')) + '\n' +
    'env_set "$1" A=3 B=new C=4\n'
  const result = spawnSync('bash', ['-c', script, 'bash', file], { encoding: 'utf8' })
  assertOk(result, 'env_set')
  assert.equal(readFileSync(file, 'utf8'), 'A=3\n# keep me\nUNKNOWN=x\nB=new\nC=4\n')
  assert.equal(statSync(file).mode & 0o777, 0o600)
  rmSync(root, { recursive: true, force: true })
})

test('postgres install is component-scoped and leaves other containers alone', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-pg-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA])
  const result = run(pkg, ['postgres', 'install', ...base(root, 'pg'), '--publish-port', '19941'], envFor(rt))
  assertOk(result, 'postgres install')
  const text = log(rt)
  assert.match(text, /-f .*\/postgres\/compose\.yaml .*up -d/)
  assert.doesNotMatch(text, /(meilisearch|server|gitea)\/compose\.yaml up/)
  assert.equal(readEnv(manifest(root), 'COMPONENTS'), 'postgres')
  assert.equal(readEnv(manifest(root), 'WITH_GITEA'), '0')
  assert.match(readEnv(manifest(root), 'DB_PASSWORD'), /^[0-9a-f]{48}$/)
  assert.equal(readEnv(manifest(root), 'POSTGRES_PUBLISH'), '127.0.0.1:19941')
  assert.ok(existsSync(join(rt.state, 'networks', 'beecodeai-pg')))
  assert.ok(existsSync(join(rt.state, 'volumes', 'beecodeai-pg_postgres-data')))
  rmSync(root, { recursive: true, force: true })
})

test('meilisearch uninstall keeps its volume and the shared network', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-meili-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA])
  assertOk(run(pkg, ['meilisearch', 'install', ...base(root, 'mi')], envFor(rt)), 'meili install')
  assert.ok(existsSync(join(rt.state, 'volumes', 'beecodeai-mi_meilisearch-data')))
  assert.ok(existsSync(join(rt.state, 'networks', 'beecodeai-mi')))
  assertOk(run(pkg, ['meilisearch', 'uninstall', ...base(root, 'mi')], envFor(rt)), 'meili uninstall')
  assert.ok(existsSync(join(rt.state, 'volumes', 'beecodeai-mi_meilisearch-data')))
  assert.ok(existsSync(join(rt.state, 'networks', 'beecodeai-mi')))
  rmSync(root, { recursive: true, force: true })
})

test('one-click install includes Gitea by default and orders components', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-full-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA])
  const args = base(root, 'full', ['--gitea-http-port', '19933', '--gitea-ssh-port', '19934', '--gitea-root-url', 'http://git.example.test:19933'])
  const result = run(pkg, ['install', ...args], envFor(rt))
  assertOk(result, 'one-click install')
  const text = log(rt)
  const pg = text.indexOf('/postgres/compose.yaml')
  const server = text.indexOf('/server/compose.yaml')
  const gitea = text.indexOf('/gitea/compose.yaml')
  assert.ok(pg >= 0 && server > pg && gitea > server, text)
  assert.equal(readEnv(manifest(root), 'COMPONENTS'), 'postgres,meilisearch,server,gitea')
  assert.equal(readEnv(manifest(root), 'WITH_GITEA'), '1')
  assert.equal(readEnv(manifest(root), 'SERVER_BUILD_ID'), buildIdA)
  assert.equal(readEnv(manifest(root), 'GITEA_ROOT_URL'), 'http://git.example.test:19933')
  assert.equal(readEnv(manifest(root), 'GITEA_URL'), 'http://git.example.test:19933')
  assert.equal(readEnv(manifest(root), 'GITEA_SERVICE_TOKEN'), 'token123')
  assert.match(readEnv(manifest(root), 'GITEA_DB_PASSWORD'), /^[0-9a-f]{48}$/)
  assert.ok((text.match(/CREATE DATABASE/g) || []).length >= 2)
  assert.match(text, /-f .*\/gitea\/compose\.yaml .*--profile runner up -d/)
  assert.ok(existsSync(join(root, 'data', 'endpoints', 'gitea.env')))
  assert.ok(existsSync(join(root, 'data', 'gitea', 'admin-password')))
  assert.equal(readEnv(manifest(root), 'DATABASE_URL'), '')
  assert.ok(existsSync(join(root, 'data', 'server-runtime.env')))
  assert.equal(statSync(join(root, 'data', 'server-runtime.env')).mode & 0o777, 0o600)
  assert.match(readFileSync(join(root, 'data', 'server-runtime.env'), 'utf8'), /^BEECODEAI_SERVER_DATABASE_URL=postgresql:\/\/beecodeai:/)
  assert.match(result.stdout, /艺爪编程服务器已就绪/)
  const status = run(pkg, ['status', ...base(root, 'full')], envFor(rt))
  assertOk(status, 'status')
  assert.match(status.stdout, /WITH_GITEA:\s+1/)
  assert.match(status.stdout, /Gitea mirror:\s+consistent/)
  const again = run(pkg, ['install', ...args], envFor(rt))
  assertOk(again, 'second install resumes without changing root URL')
  assert.equal(readEnv(manifest(root), 'GITEA_ROOT_URL'), 'http://git.example.test:19933')
  assert.equal(readEnv(manifest(root), 'GITEA_URL'), 'http://git.example.test:19933')
  const secrets = ['DB_PASSWORD', 'GITEA_DB_PASSWORD', 'GITEA_ADMIN_PASSWORD', 'GITEA_OIDC_SECRET', 'GITEA_SERVICE_TOKEN']
    .map((key) => readEnv(manifest(root), key))
    .filter(Boolean)
  const allLogs = text + '\n' + readFileSync(rt.curlLog, 'utf8')
  for (const secret of secrets) assert.ok(!allLogs.includes(secret), 'secret leaked into argv/log: ' + secret)
  rmSync(root, { recursive: true, force: true })
})

test('--no-gitea omits Gitea and keeps WITH_GITEA=0', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-nogit-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA])
  const result = run(pkg, ['install', ...base(root, 'ng', ['--no-gitea'])], envFor(rt))
  assertOk(result, 'install --no-gitea')
  assert.doesNotMatch(log(rt), /gitea\/compose\.yaml up/)
  assert.equal(readEnv(manifest(root), 'COMPONENTS'), 'postgres,meilisearch,server')
  assert.equal(readEnv(manifest(root), 'WITH_GITEA'), '0')
  assert.equal(readEnv(manifest(root), 'GITEA_DB_PASSWORD'), '')
  rmSync(root, { recursive: true, force: true })
})

test('--skip-meilisearch is a fresh-install option', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-skipmeili-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA])
  const result = run(pkg, ['install', ...base(root, 'sm', ['--no-gitea', '--skip-meilisearch'])], envFor(rt))
  assertOk(result, 'install --skip-meilisearch')
  assert.doesNotMatch(log(rt), /meilisearch\/compose\.yaml up/)
  assert.equal(readEnv(manifest(root), 'COMPONENTS'), 'postgres,server')
  assert.equal(readEnv(manifest(root), 'SKIP_MEILISEARCH'), '1')
  assert.equal(readEnv(manifest(root), 'MEILISEARCH_URL'), '')
  rmSync(root, { recursive: true, force: true })
})

test('resume before the first Server success still generates secrets', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-earlyresume-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA])
  const args = base(root, 'er', ['--no-gitea'])
  const first = run(pkg, ['install', ...args], envFor(rt, { DOCKER_TEST_FAIL_POSTGRES: '1' }))
  assert.notEqual(first.status, 0)
  assert.ok(existsSync(manifest(root)))
  assert.equal(readEnv(manifest(root), 'SECRET_KEY'), '')
  assert.equal(readEnv(manifest(root), 'SERVER_BUILD_ID'), '')
  assertOk(run(pkg, ['install', ...args], envFor(rt)), 'early resume')
  assert.match(readEnv(manifest(root), 'SECRET_KEY'), /^[0-9a-f]{64}$/)
  assert.equal(readEnv(manifest(root), 'SERVER_BUILD_ID'), buildIdA)
  rmSync(root, { recursive: true, force: true })
})

test('--with-gitea is rejected (default includes Gitea)', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-withgit-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA])
  const result = run(pkg, ['install', ...base(root, 'wg', ['--with-gitea'])], envFor(rt))
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /unknown argument: --with-gitea/)
  rmSync(root, { recursive: true, force: true })
})

test('upgrade on a fresh deployment points at install', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-freshup-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA])
  const result = run(pkg, ['upgrade', ...base(root, 'fu')], envFor(rt))
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /not installed.*run install first/)
  assert.ok(!existsSync(manifest(root)))
  rmSync(root, { recursive: true, force: true })
})

test('a non-empty data dir without deploy.env is refused', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-rogue-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA])
  const data = join(root, 'data')
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, 'rogue.txt'), 'do not adopt')
  const result = run(pkg, ['install', ...base(root, 'rogue')], envFor(rt))
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /data dir is not empty but has no deploy\.env/)
  rmSync(root, { recursive: true, force: true })
})

test('a failed Server health check is resumable and does not persist the new build id', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-resume-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA, buildIdB])
  const args = base(root, 'rs', ['--gitea-http-port', '19935', '--gitea-ssh-port', '19936'])
  const first = run(pkg, ['install', ...args], envFor(rt, { DOCKER_TEST_SERVER_EXITED: '1' }))
  assert.notEqual(first.status, 0)
  assert.ok(existsSync(manifest(root)))
  assert.equal(readEnv(manifest(root), 'SERVER_BUILD_ID'), '')
  assert.equal(readEnv(manifest(root), 'WITH_GITEA'), '0')
  assertOk(run(pkg, ['install', ...args], envFor(rt)), 'resume install')
  assert.equal(readEnv(manifest(root), 'SERVER_BUILD_ID'), buildIdB)
  assert.equal(readEnv(manifest(root), 'WITH_GITEA'), '1')
  assert.match(readFileSync(join(rt.state, 'server-image'), 'utf8'), new RegExp(buildIdB))
  assertOk(run(pkg, ['server', 'upgrade', ...args, '--image', 'beecodeai-server:' + buildIdA], envFor(rt)), 'rollback')
  assert.equal(readEnv(manifest(root), 'SERVER_BUILD_ID'), buildIdA)
  assert.match(readFileSync(join(rt.state, 'server-image'), 'utf8'), new RegExp(buildIdA))
  rmSync(root, { recursive: true, force: true })
})

test('gitea uninstall keeps Server GITEA_* keys until --clear-gitea', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-clear-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA])
  const args = base(root, 'cl', ['--gitea-http-port', '19937', '--gitea-ssh-port', '19938'])
  assertOk(run(pkg, ['install', ...args], envFor(rt)), 'install')
  const url = readEnv(manifest(root), 'GITEA_URL')
  assert.ok(url)
  assertOk(run(pkg, ['gitea', 'uninstall', ...args], envFor(rt)), 'gitea uninstall')
  assert.equal(readEnv(manifest(root), 'GITEA_URL'), url)
  assert.equal(readEnv(manifest(root), 'WITH_GITEA'), '0')
  assert.equal(readEnv(manifest(root), 'COMPONENTS'), 'postgres,meilisearch,server')
  assertOk(run(pkg, ['server', 'install', ...args, '--clear-gitea'], envFor(rt)), 'server clear-gitea')
  assert.equal(readEnv(manifest(root), 'GITEA_URL'), '')
  assert.equal(readEnv(manifest(root), 'GITEA_SERVICE_TOKEN'), '')
  assert.equal(readEnv(manifest(root), 'OIDC_CLIENT_SECRET'), '')
  assert.equal(readEnv(manifest(root), 'GITEA_SSO_SOURCE_NAME'), 'beecodeai')
  rmSync(root, { recursive: true, force: true })
})

test('create-db refuses to change an existing password without --reset-password', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-db-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA])
  assertOk(run(pkg, ['postgres', 'install', ...base(root, 'db')], envFor(rt)), 'postgres install')
  const env = envFor(rt, {
    DOCKER_TEST_ROLE_EXISTS: '1',
    DOCKER_TEST_DB_EXISTS: '1',
    DOCKER_TEST_DB_OWNER: 'beecodeai',
    DOCKER_TEST_LOGIN_FAIL: '1',
  })
  const args = ['postgres', 'create-db', ...base(root, 'db'), '--database', 'beecodeai', '--user', 'beecodeai', '--password-env', 'DB_PASSWORD']
  const denied = run(pkg, args, env)
  assert.notEqual(denied.status, 0)
  assert.match(denied.stderr, /--reset-password/)
  assert.ok(!existsSync(join(rt.state, 'password-reset')))
  assertOk(run(pkg, [...args, '--reset-password'], env), 'reset password')
  assert.ok(existsSync(join(rt.state, 'password-reset')))
  rmSync(root, { recursive: true, force: true })
})

test('external mode installs only Server and filters external.env', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-ext-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA])
  const external = join(root, 'external-source.env')
  writeFileSync(external, [
    'BEECODEAI_SERVER_DATABASE_URL=postgresql://u:p@db.example:5432/beecodeai',
    'BEECODEAI_SERVER_MEILISEARCH_URL=http://meili.example:7700',
    'BEECODEAI_SERVER_MEILISEARCH_API_KEY=key',
    'BEECODEAI_SERVER_MEILISEARCH_INDEX=tasks',
    'PATH=/evil',
    'BEECODEAI_SERVER_SECRET_KEY=must-not-override',
  ].join('\n') + '\n')
  const result = run(pkg, ['install', '--deployment', 'ext', '--data-dir', join(root, 'data'), '--public-url', 'http://127.0.0.1:19942', '--port', '19942', '--external-env-file', external], envFor(rt))
  assertOk(result, 'external install')
  const text = log(rt)
  assert.doesNotMatch(text, /(postgres|meilisearch|gitea)\/compose\.yaml up/)
  assert.match(text, /\/server\/compose\.yaml .*up -d server/)
  assert.equal(readEnv(manifest(root), 'COMPONENTS'), 'server')
  assert.equal(readEnv(manifest(root), 'EXTERNAL_DEPS'), '1')
  assert.equal(readEnv(manifest(root), 'DATABASE_URL'), '')
  assert.equal(readFileSync(join(root, 'data', 'server-runtime.env'), 'utf8'), '')
  const copied = readFileSync(join(root, 'data', 'external.env'), 'utf8')
  assert.match(copied, /BEECODEAI_SERVER_DATABASE_URL=/)
  assert.doesNotMatch(copied, /PATH=/)
  assert.doesNotMatch(copied, /SECRET_KEY=/)
  rmSync(root, { recursive: true, force: true })
})

test('external mode imports Gitea/OIDC config from external.env', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-extgit-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA])
  const url = 'http://gitea.example.test:13300'
  const token = 'g'.repeat(40)
  const secret = 's'.repeat(64)
  const external = join(root, 'external-source.env')
  writeFileSync(external, [
    'BEECODEAI_SERVER_DATABASE_URL=postgresql://u:p@db.example:5432/beecodeai',
    'BEECODEAI_SERVER_GITEA_URL=' + url,
    'BEECODEAI_SERVER_GITEA_SERVICE_TOKEN=' + token,
    'BEECODEAI_SERVER_OIDC_CLIENT_SECRET=' + secret,
  ].join('\n') + '\n')
  const common = ['--deployment', 'extg', '--data-dir', join(root, 'data'), '--public-url', 'http://127.0.0.1:19943', '--port', '19943']
  assertOk(run(pkg, ['install', ...common, '--external-env-file', external], envFor(rt)), 'external install')
  assert.equal(readEnv(manifest(root), 'GITEA_URL'), url)
  assert.equal(readEnv(manifest(root), 'GITEA_SERVICE_TOKEN'), token)
  assert.equal(readEnv(manifest(root), 'OIDC_CLIENT_SECRET'), secret)
  assertOk(run(pkg, ['upgrade', ...common], envFor(rt)), 'external upgrade')
  assert.equal(readEnv(manifest(root), 'GITEA_URL'), url)
  assert.equal(readEnv(manifest(root), 'GITEA_SERVICE_TOKEN'), token)
  assert.equal(readEnv(manifest(root), 'OIDC_CLIENT_SECRET'), secret)
  rmSync(root, { recursive: true, force: true })
})

test('gitea uses explicit PostgreSQL networking and does not create the database', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-gext-'))
  const rt = makeRuntime(root)
  mkdirSync(join(rt.state, 'networks', 'dbnet'), { recursive: true })
  const pkg = writePackage(root, [buildIdA])
  const common = [
    'gitea', 'install',
    '--deployment', 'gext', '--data-dir', join(root, 'data'),
    '--public-url', 'http://127.0.0.1:19931', '--port', '19931',
    '--database-host', 'pg.example', '--database-port', '5432',
    '--database-name', 'gitea', '--database-user', 'gitea',
    '--database-password-env', 'GITEA_TEST_PW', '--database-network', 'dbnet',
    '--http-port', '19951', '--ssh-port', '19952',
    '--root-url', 'http://127.0.0.1:19951',
    '--server-public-url', 'http://127.0.0.1:19931',
  ]
  const env = envFor(rt, { GITEA_TEST_PW: 'secret123' })
  const result = run(pkg, [...common, '--no-runner', '--image', 'gitea:test'], env)
  assertOk(result, 'gitea external pg install')
  assert.equal(readEnv(manifest(root), 'GITEA_DB_HOST'), 'pg.example')
  assert.equal(readEnv(manifest(root), 'GITEA_DB_NETWORK'), 'dbnet')
  assert.equal(readEnv(manifest(root), 'GITEA_DB_PASSWORD'), 'secret123')
  assert.equal(readEnv(manifest(root), 'COMPONENTS'), 'gitea')
  assert.equal(readEnv(manifest(root), 'WITH_GITEA'), '0')
  assert.equal(readEnv(manifest(root), 'GITEA_RUNNER_ENABLED'), '0')
  assert.doesNotMatch(log(rt), /CREATE DATABASE|CREATE ROLE/)
  assert.match(readFileSync(join(rt.state, 'server-image'), 'utf8'), /gitea:test/)
  assert.doesNotMatch(log(rt), /--profile runner up/)
  assert.equal(existsSync(join(rt.state, 'containers', 'beecodeai-runner-gext')), false)
  const compose = readFileSync(join(pkg, 'components', 'gitea', 'compose.yaml'), 'utf8')
  assert.match(compose, /dbnet:/)
  assert.match(compose, /name: \$\{GITEA_DB_NETWORK\}/)
  assertOk(run(pkg, [...common, '--runner'], env), 'gitea runner re-enable')
  assert.equal(readEnv(manifest(root), 'GITEA_RUNNER_ENABLED'), '1')
  assert.match(log(rt), /-f .*\/gitea\/compose\.yaml .*--profile runner up -d/)
  assert.ok(existsSync(join(rt.state, 'containers', 'beecodeai-runner-gext')))
  assert.match(readFileSync(join(rt.state, 'server-image'), 'utf8'), /gitea\/gitea:1\.27\.3/)
  rmSync(root, { recursive: true, force: true })
})


test('component --image and published ports apply and survive upgrade', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-img-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA])
  assertOk(run(pkg, ['postgres', 'install', ...base(root, 'img'), '--image', 'postgres:16-alpine', '--publish-port', '19961'], envFor(rt)), 'postgres custom image')
  assert.match(readFileSync(join(rt.state, 'last-runtime.yaml'), 'utf8'), /image: postgres:16-alpine/)
  assert.match(readFileSync(join(rt.state, 'last-runtime.yaml'), 'utf8'), /127\.0\.0\.1:19961:5432/)
  assert.equal(readEnv(manifest(root), 'POSTGRES_PUBLISH'), '127.0.0.1:19961')
  assertOk(run(pkg, ['postgres', 'upgrade', ...base(root, 'img')], envFor(rt)), 'postgres upgrade')
  assert.match(readFileSync(join(rt.state, 'last-runtime.yaml'), 'utf8'), /image: postgres:17\.11-bookworm/)
  assert.match(readFileSync(join(rt.state, 'last-runtime.yaml'), 'utf8'), /127\.0\.0\.1:19961:5432/)
  assert.equal(readEnv(manifest(root), 'POSTGRES_PUBLISH'), '127.0.0.1:19961')

  const miArgs = [
    'meilisearch', 'install', '--deployment', 'imgmi', '--data-dir', join(root, 'data-mi'),
    '--public-url', 'http://127.0.0.1:19931', '--port', '19931',
    '--image', 'getmeili/meilisearch:v1.0', '--publish-port', '19962',
  ]
  assertOk(run(pkg, miArgs, envFor(rt)), 'meili custom image')
  assert.match(readFileSync(join(rt.state, 'last-runtime.yaml'), 'utf8'), /image: getmeili\/meilisearch:v1\.0/)
  assert.match(readFileSync(join(rt.state, 'last-runtime.yaml'), 'utf8'), /127\.0\.0\.1:19962:7700/)
  const miUpgrade = ['meilisearch', 'upgrade', '--deployment', 'imgmi', '--data-dir', join(root, 'data-mi'), '--public-url', 'http://127.0.0.1:19931', '--port', '19931']
  assertOk(run(pkg, miUpgrade, envFor(rt)), 'meili upgrade')
  assert.match(readFileSync(join(rt.state, 'last-runtime.yaml'), 'utf8'), /image: getmeili\/meilisearch:v1\.53\.1/)
  assert.match(readFileSync(join(rt.state, 'last-runtime.yaml'), 'utf8'), /127\.0\.0\.1:19962:7700/)
  assert.equal(readEnv(join(root, 'data-mi', 'deploy.env'), 'MEILISEARCH_PUBLISH'), '127.0.0.1:19962')
  rmSync(root, { recursive: true, force: true })
})

test('reset-password with a new value updates DB_PASSWORD and Server runtime', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-reset-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA])
  assertOk(run(pkg, ['install', ...base(root, 'rst', ['--no-gitea', '--skip-meilisearch'])], envFor(rt)), 'install')
  const oldPassword = readEnv(manifest(root), 'DB_PASSWORD')
  const passwordFile = join(root, 'new.pw')
  writeFileSync(passwordFile, 'newpass123\n')
  chmodSync(passwordFile, 0o600)
  const env = envFor(rt, {
    DOCKER_TEST_ROLE_EXISTS: '1',
    DOCKER_TEST_DB_EXISTS: '1',
    DOCKER_TEST_DB_OWNER: 'beecodeai',
    DOCKER_TEST_LOGIN_FAIL: '1',
  })
  const args = ['postgres', 'create-db', ...base(root, 'rst'), '--database', 'beecodeai', '--user', 'beecodeai', '--password-file', passwordFile, '--reset-password']
  assertOk(run(pkg, args, env), 'reset password')
  assert.equal(readEnv(manifest(root), 'DB_PASSWORD'), 'newpass123')
  assert.notEqual(oldPassword, 'newpass123')
  assert.match(readFileSync(join(root, 'data', 'server-runtime.env'), 'utf8'), /newpass123/)
  assert.ok((log(rt).match(/\/server\/compose\.yaml .*up -d server/g) || []).length >= 2)
  rmSync(root, { recursive: true, force: true })
})

test('bundled Server without a Meilisearch endpoint fails loud', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-nomeili-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA])
  assertOk(run(pkg, ['postgres', 'install', ...base(root, 'nm')], envFor(rt)), 'postgres install')
  const result = run(pkg, ['server', 'install', ...base(root, 'nm'), '--database-host', 'beecodeai-postgres-nm'], envFor(rt))
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Meilisearch is enabled but no endpoint/)
  assert.match(result.stderr, /deploy\.sh meilisearch install/)
  assert.doesNotMatch(result.stderr, /pass --skip-meilisearch/)
  assert.doesNotMatch(log(rt), /\/server\/compose\.yaml .*up -d server/)
  rmSync(root, { recursive: true, force: true })
})

test('server install after meilisearch install uses the published endpoint file', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-mefallback-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA])
  assertOk(run(pkg, ['postgres', 'install', ...base(root, 'mf')], envFor(rt)), 'postgres install')
  assertOk(run(pkg, ['meilisearch', 'install', ...base(root, 'mf')], envFor(rt)), 'meili install')
  const result = run(pkg, ['server', 'install', ...base(root, 'mf'), '--database-host', 'beecodeai-postgres-mf'], envFor(rt))
  assertOk(result, 'server install uses meilisearch endpoint')
  assert.match(log(rt), /\/server\/compose\.yaml .*up -d server/)
  assert.equal(readEnv(manifest(root), 'MEILISEARCH_URL'), 'http://beecodeai-meilisearch-mf:7700')
  assert.match(readEnv(manifest(root), 'MEILISEARCH_API_KEY'), /^[0-9a-f]{48}$/)
  rmSync(root, { recursive: true, force: true })
})

test('full uninstall clears COMPONENTS and a new install starts from the default plan', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-uninstall-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA])
  const args = base(root, 'un', ['--no-gitea', '--skip-meilisearch'])
  assertOk(run(pkg, ['install', ...args], envFor(rt)), 'install')
  assert.equal(readEnv(manifest(root), 'COMPONENTS'), 'postgres,server')
  assertOk(run(pkg, ['uninstall', ...args], envFor(rt)), 'uninstall')
  assert.equal(readEnv(manifest(root), 'COMPONENTS'), '')
  assert.equal(readEnv(manifest(root), 'WITH_GITEA'), '0')
  const status = run(pkg, ['status', ...args], envFor(rt))
  assertOk(status, 'status after uninstall')
  assert.match(status.stdout, /Components:\s+none/)
  assertOk(run(pkg, ['install', ...args], envFor(rt)), 'reinstall')
  assert.equal(readEnv(manifest(root), 'COMPONENTS'), 'postgres,server')
  rmSync(root, { recursive: true, force: true })
})

test('create-db --reset-password reads deploy.env and rebuilds with the running Server image', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-reset2-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA])
  assertOk(run(pkg, ['install', ...base(root, 'rst2', ['--no-gitea', '--skip-meilisearch'])], envFor(rt)), 'install')
  assertOk(run(pkg, ['server', 'upgrade', ...base(root, 'rst2'), '--image', 'beecodeai-server:' + buildIdC], envFor(rt)), 'rollback')
  assert.match(readFileSync(join(rt.state, 'image-server'), 'utf8'), new RegExp(buildIdC))
  const file = manifest(root)
  writeFileSync(file, readFileSync(file, 'utf8').replace(/^DB_PASSWORD=.*$/m, 'DB_PASSWORD=newpass-from-env'))
  const env = envFor(rt, {
    DOCKER_TEST_ROLE_EXISTS: '1',
    DOCKER_TEST_DB_EXISTS: '1',
    DOCKER_TEST_DB_OWNER: 'beecodeai',
    DOCKER_TEST_LOGIN_FAIL: '1',
  })
  const args = ['postgres', 'create-db', ...base(root, 'rst2'), '--database', 'beecodeai', '--user', 'beecodeai', '--password-env', 'DB_PASSWORD', '--reset-password']
  assertOk(run(pkg, args, env), 'reset from deploy.env')
  assert.equal(readEnv(file, 'DB_PASSWORD'), 'newpass-from-env')
  assert.match(readFileSync(join(root, 'data', 'server-runtime.env'), 'utf8'), /newpass-from-env/)
  assert.match(readFileSync(join(rt.state, 'image-server'), 'utf8'), new RegExp(buildIdC))
  assert.ok((log(rt).match(/\/server\/compose\.yaml .*up -d server/g) || []).length >= 3)
  rmSync(root, { recursive: true, force: true })
})

test('create-db --reset-password rebuilds Gitea with its running image', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-greset-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA])
  const args = base(root, 'gres', ['--gitea-http-port', '19943', '--gitea-ssh-port', '19944'])
  assertOk(run(pkg, ['install', ...args], envFor(rt)), 'install')
  assertOk(run(pkg, ['gitea', 'upgrade', ...base(root, 'gres'), '--image', 'gitea/gitea:1.26'], envFor(rt)), 'gitea rollback')
  assert.match(readFileSync(join(rt.state, 'image-gitea'), 'utf8'), /gitea\/gitea:1\.26/)
  const file = manifest(root)
  writeFileSync(file, readFileSync(file, 'utf8').replace(/^GITEA_DB_PASSWORD=.*$/m, 'GITEA_DB_PASSWORD=newgiteapass'))
  const env = envFor(rt, {
    DOCKER_TEST_ROLE_EXISTS: '1',
    DOCKER_TEST_DB_EXISTS: '1',
    DOCKER_TEST_DB_OWNER: 'gitea',
    DOCKER_TEST_LOGIN_FAIL: '1',
  })
  const cdb = ['postgres', 'create-db', ...base(root, 'gres'), '--database', 'gitea', '--user', 'gitea', '--password-env', 'GITEA_DB_PASSWORD', '--reset-password']
  assertOk(run(pkg, cdb, env), 'gitea reset')
  assert.equal(readEnv(file, 'GITEA_DB_PASSWORD'), 'newgiteapass')
  assert.match(readFileSync(join(rt.state, 'image-gitea'), 'utf8'), /gitea\/gitea:1\.26/)
  rmSync(root, { recursive: true, force: true })
})

test('configure-oidc creates the source once without putting secrets in argv', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-oidc-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA])
  const args = base(root, 'oidc', ['--gitea-http-port', '19945', '--gitea-ssh-port', '19946'])
  assertOk(run(pkg, ['install', ...args], envFor(rt)), 'install')
  const endpoint = join(root, 'data', 'endpoints', 'gitea.env')
  const secret = readEnv(manifest(root), 'GITEA_OIDC_SECRET')
  assert.ok(secret)
  rmSync(join(rt.state, 'last-sql'), { force: true })
  rmSync(join(rt.state, 'restart.log'), { force: true })
  const cfgArgs = ['gitea', 'configure-oidc', ...base(root, 'oidc'), '--server-public-url', 'http://git.example.test:9630']
  assertOk(run(pkg, cfgArgs, envFor(rt)), 'create oidc source')
  const sql = readFileSync(join(rt.state, 'last-sql'), 'utf8')
  assert.match(sql, /INSERT INTO login_source/)
  assert.match(sql, new RegExp(secret))
  assert.match(sql, /http:\/\/git\.example\.test:9630\/\.well-known\/openid-configuration/)
  assert.match(readFileSync(join(rt.state, 'restart.log'), 'utf8'), /beecodeai-gitea-oidc/)
  assert.equal(readEnv(endpoint, 'GITEA_OIDC_CLIENT_SECRET'), secret)
  assert.ok(!log(rt).includes(secret), 'secret leaked into docker argv/log')
  writeFileSync(join(rt.state, 'last-sql'), '')
  const restarts = readFileSync(join(rt.state, 'restart.log'), 'utf8').trim().split('\n').length
  const again = run(pkg, cfgArgs, envFor(rt))
  assertOk(again, 'configure oidc again')
  assert.match(again.stdout, /already exists; skipping/)
  assert.doesNotMatch(readFileSync(join(rt.state, 'last-sql'), 'utf8'), /INSERT INTO login_source/)
  assert.equal(readFileSync(join(rt.state, 'restart.log'), 'utf8').trim().split('\n').length, restarts)
  rmSync(root, { recursive: true, force: true })
})


test('upgrade derives Gitea DB keys for a pre-componentization deploy.env', () => {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-legacy-'))
  const rt = makeRuntime(root)
  const pkg = writePackage(root, [buildIdA])
  const data = join(root, 'data')
  mkdirSync(join(data, 'gitea'), { recursive: true })
  const oldEnv = [
    'DEPLOYMENT=legacy',
    'PORT=19931',
    'PUBLIC_URL=http://127.0.0.1:19931',
    'INSTALL_USER=ubuntu',
    'DATA_DIR=' + data,
    'DB_PASSWORD=olddbpass',
    'MEILI_MASTER_KEY=oldmeili',
    'BOOTSTRAP_CODE=ABCDEFGH',
    'SECRET_KEY=' + 'a'.repeat(64),
    'SKIP_MEILISEARCH=0',
    'WITH_GITEA=1',
    'GITEA_HTTP_PORT=19933',
    'GITEA_SSH_PORT=19934',
    'GITEA_DB_PASSWORD=oldgiteapass',
    'GITEA_ADMIN_PASSWORD=adminpass',
    'GITEA_OIDC_SECRET=oldoidc',
    'GITEA_SERVICE_TOKEN=',
    'SERVER_BUILD_ID=' + buildIdA,
    'EXTERNAL_DEPS=0',
    'EXTERNAL_ENV_FILE=' + join(data, 'external.env'),
    'EXTERNAL_NETWORK=',
    'ATTACHMENT_VOLUME=beecodeai-legacy-server-attachments',
  ].join('\n') + '\n'
  writeFileSync(join(data, 'deploy.env'), oldEnv)
  chmodSync(join(data, 'deploy.env'), 0o600)
  const result = run(pkg, ['upgrade', ...base(root, 'legacy')], envFor(rt))
  assertOk(result, 'legacy upgrade')
  assert.equal(readEnv(manifest(root), 'GITEA_DB_HOST'), 'beecodeai-postgres-legacy')
  assert.equal(readEnv(manifest(root), 'GITEA_DB_PORT'), '5432')
  assert.equal(readEnv(manifest(root), 'GITEA_DB_NAME'), 'gitea')
  assert.equal(readEnv(manifest(root), 'GITEA_DB_USER'), 'gitea')
  assert.equal(readEnv(manifest(root), 'COMPONENTS'), 'postgres,meilisearch,server,gitea')
  assert.equal(readEnv(manifest(root), 'WITH_GITEA'), '1')
  assert.match(log(rt), /gitea\/compose\.yaml .*up -d gitea/)
  rmSync(root, { recursive: true, force: true })
})
