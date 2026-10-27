import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

const repo = process.cwd()

function packageCopy() {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-deploy-'))
  cpSync(join(repo, 'deploy', 'enterprise', 'components'), join(root, 'components'), { recursive: true })
  cpSync(join(repo, 'deploy', 'enterprise', 'deploy.sh'), join(root, 'deploy.sh'))
  cpSync(join(repo, 'deploy', 'enterprise', 'deploy.env.example'), join(root, 'deploy.env.example'))
  return root
}

function writeDeployEnv(pkg, lines = []) {
  const base = [
    'DEPLOYMENT=smoke',
    'PORT=19630',
    'PUBLIC_URL=http://10.1.2.3:19630',
    'DB_PASSWORD=db-password',
    'SECRET_KEY=secret-key',
    'BOOTSTRAP_CODE=bootstrap',
    'OIDC_CLIENT_ID=beecodeai',
    'GITEA_OIDC_SECRET=oidc-secret',
    'OIDC_CLIENT_SECRET=oidc-secret',
  ]
  writeFileSync(join(pkg, 'deploy.env'), base.concat(lines).join('\n') + '\n')
}

const fakeDockerLines = [
  '#!/usr/bin/env bash',
  'set -u',
  'log="${FAKE_DOCKER_LOG:?}"',
  'echo "$*" >>"$log"',
  'stdin=""',
  'if [[ ! -t 0 ]]; then stdin=$(cat || true); fi',
  'if [[ -n "$stdin" ]]; then echo "STDIN:$stdin" >>"$log"; fi',
  'cmd="${1:-}"',
  'if [[ $# -gt 0 ]]; then shift; fi',
  'case "$cmd" in',
  '  info|version|load|rm|restart|tag) exit 0 ;;',
  '  network) exit 0 ;;',
  '  volume)',
  '    case "${1:-}" in',
  '      inspect) if [[ -f "$FAKE_DOCKER_STATE/volume-exists" ]]; then exit 0; else exit 1; fi ;;',
  '      *) exit 0 ;;',
  '    esac ;;',
  '  image) exit 0 ;;',
  '  inspect)',
  '    if [[ "$*" == *"beecodeai-server"* && -f "$FAKE_DOCKER_STATE/server-missing" ]]; then exit 1; fi',
  '    fmt="${2:-}"',
  '    case "$fmt" in',
  '      *State.Health*) echo healthy ;;',
  '      *State.Status*) echo running ;;',
  '      *Config.Image*) echo "fake/image:tag" ;;',
  '      *Mounts*) echo "true|/tmp" ;;',
  '      *) echo "" ;;',
  '    esac ;;',
  '  compose)',
  '    prev=""',
  '    for a in "$@"; do',
  '      if [[ "$prev" == "-f" && -f "$a" ]]; then',
  '        echo "FILE:$a" >>"$FAKE_DOCKER_FILES"',
  '        cat "$a" >>"$FAKE_DOCKER_FILES"',
  '        echo "---" >>"$FAKE_DOCKER_FILES"',
  '      fi',
  '      prev="$a"',
  '    done ;;',
  '  exec)',
  '    all="$* $stdin"',
  '    if [[ "$all" == *"gitea admin user list"* ]]; then',
  '      if [[ -f "$FAKE_DOCKER_STATE/admin-exists" ]]; then echo "1 admin admin@localhost"; fi',
  '      exit 0',
  '    fi',
  '    if [[ "$all" == *"gitea admin user create"* ]]; then',
  '      touch "$FAKE_DOCKER_STATE/admin-exists"',
  '      echo "generated random password is \'fakepassword\'"',
  '      exit 0',
  '    fi',
  '    if [[ "$all" == *"gitea admin user generate-access-token"* ]]; then',
  '      echo "faketoken"',
  '      exit 0',
  '    fi',
  '    if [[ "$all" == *"hostname -i"* ]]; then echo "172.18.0.2"; exit 0; fi',
  '    if [[ "$all" == *"curl"* ]]; then',
  '      if [[ -f "$FAKE_DOCKER_STATE/discovery-down" ]]; then exit 7; fi',
  '      exit 0',
  '    fi',
  '    if [[ "$all" == *"psql"* ]]; then',
  '      if [[ "$all" == *"pg_get_userbyid"* ]]; then',
  '        if [[ "$all" == *"gitea"* ]]; then echo gitea; else echo beecodeai; fi',
  '        exit 0',
  '      fi',
  '      if [[ "$all" == *"pg_roles"* ]]; then',
  '        if [[ -f "$FAKE_DOCKER_STATE/role-missing" ]]; then exit 0; else echo 1; fi',
  '        exit 0',
  '      fi',
  '      if [[ "$all" == *"pg_database"* ]]; then echo 1; exit 0; fi',
  '      echo 1',
  '      exit 0',
  '    fi',
  '    exit 0 ;;',
  '  run)',
  '    if [[ "$*" == *"gitea-runner-token.js"* ]]; then echo "RUNNER_TOKEN_RUN" >>"$FAKE_DOCKER_LOG"; exit 0; fi',
  '    if [[ -f "$FAKE_DOCKER_STATE/window-fail" && "$stdin" == *"to_regclass"* ]]; then exit 1; fi',
  '    if [[ -f "$FAKE_DOCKER_STATE/count-fail" && "$stdin" == *"action_runner_token"* && "$stdin" == *"count(*)"* ]]; then exit 1; fi',
  '    if [[ "$stdin" == *"from login_source"* ]]; then exit 0; fi',
  '    if [[ "$stdin" == *"to_regclass"* ]]; then',
  '      if [[ -f "$FAKE_DOCKER_STATE/upgrade" ]]; then echo t; else echo f; fi',
  '      exit 0',
  '    fi',
  "    if [[ \"$stdin\" == *'from \"user\"'* ]]; then",
  '      if [[ -f "$FAKE_DOCKER_STATE/upgrade" ]]; then echo 1; else echo 0; fi',
  '      exit 0',
  '    fi',
  '    if [[ "$stdin" == *"external_login_user"* ]]; then echo 0; exit 0; fi',
  '    if [[ "$stdin" == *"action_runner"* ]]; then echo 0; exit 0; fi',
  '    echo 1 ;;',
  '  *) exit 0 ;;',
  'esac',
]

const fakeCurlLines = [
  '#!/usr/bin/env bash',
  'echo "CURL:$*" >>"${FAKE_DOCKER_LOG:?}"',
  'url=""',
  'for a in "$@"; do if [[ "$a" == http* ]]; then url="$a"; fi; done',
  'case "$url" in',
  '  *.well-known/openid-configuration) echo "{\\"issuer\\":\\"http://x\\"}" ;;',
  '  */api/v1/user) exit 0 ;;',
  '  */tokens) echo "{\\"sha1\\":\\"faketoken\\"}" ;;',
  '  */registration-token) echo "{\\"token\\":\\"fakerunner\\"}" ;;',
  '  *) exit 0 ;;',
  'esac',
]

function fakeTools(pkg) {
  const bin = join(pkg, 'fakebin')
  const state = join(pkg, 'fakestate')
  mkdirSync(bin, { recursive: true })
  mkdirSync(state, { recursive: true })
  writeFileSync(join(bin, 'docker'), fakeDockerLines.join('\n') + '\n', { mode: 0o755 })
  writeFileSync(join(bin, 'curl'), fakeCurlLines.join('\n') + '\n', { mode: 0o755 })
  return {
    bin,
    state,
    env: {
      PATH: bin + ':' + process.env.PATH,
      BEECODEAI_DEPLOY_TEST_ROOT: '1',
      FAKE_DOCKER_LOG: join(pkg, 'fake.log'),
      FAKE_DOCKER_FILES: join(pkg, 'fake.files'),
      FAKE_DOCKER_STATE: state,
    },
  }
}

function run(pkg, script, env = {}, args = []) {
  return spawnSync(script, args, {
    cwd: pkg,
    encoding: 'utf8',
    env: { ...process.env, BEECODEAI_DEPLOY_TEST_ROOT: '1', ...env },
  })
}

function bash(pkg, script, env = {}) {
  return spawnSync('bash', ['-c', script], {
    cwd: pkg,
    encoding: 'utf8',
    env: { ...process.env, BEECODEAI_DEPLOY_TEST_ROOT: '1', ...env },
  })
}

function artifact(pkg, buildId = '20250101000000-abcdefabcdef') {
  const dir = join(pkg, 'server-artifacts', buildId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'metadata.json'), JSON.stringify({ buildId }))
  return buildId
}

test('deploy.sh rejects arguments, including the old install action', () => {
  const pkg = packageCopy()
  for (const arg of ['install', 'upgrade', 'status', '--help']) {
    const result = run(pkg, join(pkg, 'deploy.sh'), {}, [arg])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /unknown argument/)
  }
})

test('component installers reject arguments', () => {
  const pkg = packageCopy()
  for (const component of ['postgres', 'meilisearch', 'server', 'gitea']) {
    const result = run(pkg, join(pkg, 'components', component, 'install.sh'), {}, ['install'])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /unknown argument/)
  }
})

test('ensure_deploy_env creates package-local config and identity marker', () => {
  const pkg = packageCopy()
  writeDeployEnv(pkg)
  const result = bash(pkg, '. components/lib/common.sh; ensure_deploy_env; echo "$DEPLOYMENT|$PORT|$GITEA_OIDC_SECRET|$OIDC_CLIENT_SECRET"')
  assert.equal(result.status, 0, result.stderr)
  const [deployment, port, oidc, client] = result.stdout.trim().split('|')
  assert.equal(deployment, 'smoke')
  assert.equal(port, '19630')
  assert.equal(oidc, client)
  assert.equal(readFileSync(join(pkg, 'data/deployment'), 'utf8').trim(), 'smoke')
  assert.equal(statSync(join(pkg, 'deploy.env')).mode & 0o777, 0o600)
  const env = readFileSync(join(pkg, 'deploy.env'), 'utf8')
  assert.match(env, /^DEPLOYMENT=smoke$/m)
  assert.doesNotMatch(env, /^GITEA_DB_PASSWORD=/m)
  assert.doesNotMatch(env, /^COMPONENTS=/m)
})

test('ensure_deploy_env is idempotent and refuses a changed deployment', () => {
  const pkg = packageCopy()
  writeDeployEnv(pkg)
  assert.equal(bash(pkg, '. components/lib/common.sh; ensure_deploy_env').status, 0)
  const first = readFileSync(join(pkg, 'deploy.env'), 'utf8')
  assert.equal(bash(pkg, '. components/lib/common.sh; ensure_deploy_env').status, 0)
  const second = readFileSync(join(pkg, 'deploy.env'), 'utf8')
  const key = (text, name) => text.split('\n').find((line) => line.startsWith(name + '=')) || ''
  assert.equal(key(first, 'GITEA_OIDC_SECRET'), key(second, 'GITEA_OIDC_SECRET'))
  assert.equal(key(first, 'DB_PASSWORD'), key(second, 'DB_PASSWORD'))

  writeFileSync(join(pkg, 'deploy.env'), second.replace(/^DEPLOYMENT=.*$/m, 'DEPLOYMENT=erp'))
  const changed = bash(pkg, '. components/lib/common.sh; ensure_deploy_env')
  assert.notEqual(changed.status, 0)
  assert.match(changed.stderr, /does not match data\/deployment/)
})

test('deploy.env rejects removed keys and invalid values', () => {
  const pkg = packageCopy()
  writeDeployEnv(pkg, ['COMPONENTS=postgres,server'])
  let result = bash(pkg, '. components/lib/common.sh; ensure_deploy_env')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /unsupported key COMPONENTS/)

  writeDeployEnv(pkg, ['GITEA_HTTP_PORT=13300'])
  result = bash(pkg, '. components/lib/common.sh; ensure_deploy_env')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /belongs in components\/gitea\/gitea.env/)

  writeDeployEnv(pkg, ['GITEA_RUNNER_TOKEN=old'])
  result = bash(pkg, '. components/lib/common.sh; ensure_deploy_env')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /removed; the built-in runner/)

  writeDeployEnv(pkg)
  writeFileSync(join(pkg, 'deploy.env'), readFileSync(join(pkg, 'deploy.env'), 'utf8').replace('PORT=19630', 'PORT=70000'))
  result = bash(pkg, '. components/lib/common.sh; ensure_deploy_env')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /invalid PORT/)

  writeDeployEnv(pkg)
  writeFileSync(join(pkg, 'deploy.env'), readFileSync(join(pkg, 'deploy.env'), 'utf8').replace('PUBLIC_URL=http://10.1.2.3:19630', 'PUBLIC_URL=ftp://x'))
  result = bash(pkg, '. components/lib/common.sh; ensure_deploy_env')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /invalid PUBLIC_URL/)
})

test('component env rejects shared/unknown keys and invalid gitea settings', () => {
  const pkg = packageCopy()
  writeDeployEnv(pkg)
  writeFileSync(join(pkg, 'components/gitea/gitea.env'), 'GITEA_DB_PASSWORD=secret\n')
  let result = bash(pkg, '. components/lib/common.sh; ensure_deploy_env; init_component_paths gitea')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /shared key; put it in deploy.env/)

  writeFileSync(join(pkg, 'components/gitea/gitea.env'), 'COMPONENTS=postgres\n')
  result = bash(pkg, '. components/lib/common.sh; ensure_deploy_env; init_component_paths gitea')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /unknown key COMPONENTS/)

  writeFileSync(join(pkg, 'components/gitea/gitea.env'), 'GITEA_HTTP_PORT=13300\nGITEA_SSH_PORT=13300\n')
  result = bash(pkg, '. components/lib/common.sh; ensure_deploy_env; init_component_paths gitea')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /must differ/)

  writeFileSync(join(pkg, 'components/gitea/gitea.env'), 'GITEA_DB_HOST=pg.internal\n')
  result = bash(pkg, '. components/lib/common.sh; ensure_deploy_env; init_component_paths gitea')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /GITEA_DB_PORT is required/)

  writeFileSync(join(pkg, 'components/gitea/gitea.env'), 'GITEA_DB_SSL_MODE=require\n')
  result = bash(pkg, '. components/lib/common.sh; ensure_deploy_env; init_component_paths gitea')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /must be empty or disable/)
})

test('render_component_env gives each component its own compose project and local Gitea DB host', () => {
  const pkg = packageCopy()
  writeDeployEnv(pkg)
  const result = bash(pkg, '. components/lib/common.sh; ensure_deploy_env; init_component_paths gitea; render_component_env; echo "$PROJECT|$NETWORK|$GITEA_HTTP_PORT_VALUE"')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), 'beecodeai-smoke-gitea|beecodeai-smoke|13300')
  const env = readFileSync(join(pkg, 'components/gitea/.env'), 'utf8')
  assert.match(env, /^COMPOSE_PROJECT_NAME=beecodeai-smoke-gitea$/m)
  assert.match(env, /^NETWORK=beecodeai-smoke$/m)
  assert.match(env, /^GITEA_DB_HOST=beecodeai-postgres-smoke$/m)
  assert.match(env, /^GITEA_ROOT_URL=http:\/\/10.1.2.3:13300$/m)
  assert.doesNotMatch(env, /^SERVER_NETWORK=/m)
})

test('full install runs postgres, meilisearch, gitea, server and only announces first install once', () => {
  const pkg = packageCopy()
  writeDeployEnv(pkg)
  const fake = fakeTools(pkg)
  const order = join(pkg, 'order.log')
  for (const component of ['postgres', 'meilisearch', 'gitea', 'server']) {
    const file = join(pkg, 'components', component, 'install.sh')
    writeFileSync(file, [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'name=$(basename "$(dirname "$0")")',
      'echo "$name" >> "$ORDER_LOG"',
      'if [[ "$name" == "gitea" && ! -f "$(cd "$(dirname "$0")/../.." && pwd)/data/endpoints/gitea.env" ]]; then',
      '  mkdir -p "$(cd "$(dirname "$0")/../.." && pwd)/data/endpoints"',
      '  echo "GITEA_URL=http://gitea" > "$(cd "$(dirname "$0")/../.." && pwd)/data/endpoints/gitea.env"',
      'fi',
    ].join('\n') + '\n', { mode: 0o755 })
  }
  const env = { ...fake.env, ORDER_LOG: order }
  let result = run(pkg, join(pkg, 'deploy.sh'), env)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(readFileSync(order, 'utf8').trim().split('\n'), ['postgres', 'meilisearch', 'gitea', 'server'])
  assert.match(result.stdout, /First install: Git 配置已自动写入/)

  result = run(pkg, join(pkg, 'deploy.sh'), env)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Existing deployment: Git 配置已收敛/)
  assert.doesNotMatch(result.stdout, /First install:/)
})

test('postgres installer publishes POSTGRES_PUBLISH and skips the local gitea database for an external Gitea DB', () => {
  const pkg = packageCopy()
  writeDeployEnv(pkg)
  const fake = fakeTools(pkg)
  writeFileSync(join(pkg, 'components/postgres/postgres.env'), 'POSTGRES_PUBLISH=127.0.0.1:25432\n')
  let result = run(pkg, join(pkg, 'components/postgres/install.sh'), fake.env)
  assert.equal(result.status, 0, result.stderr)
  assert.match(readFileSync(join(pkg, 'fake.files'), 'utf8'), /127\.0\.0\.1:25432:5432/)

  writeFileSync(join(pkg, 'components/gitea/gitea.env'), 'GITEA_DB_HOST=pg.internal\nGITEA_DB_PORT=5432\nGITEA_DB_NAME=gitea\nGITEA_DB_USER=gitea\n')
  writeFileSync(join(pkg, 'deploy.env'), readFileSync(join(pkg, 'deploy.env'), 'utf8').replace(/^GITEA_DB_PASSWORD=.*\n/m, '').replace(/^GITEA_DB_PASSWORD=.*$/m, ''))
  writeFileSync(join(pkg, 'fake.log'), '')
  result = run(pkg, join(pkg, 'components/postgres/install.sh'), fake.env)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Gitea uses an external database/)
  assert.doesNotMatch(readFileSync(join(pkg, 'fake.log'), 'utf8'), /CREATE ROLE "gitea"/)
  assert.doesNotMatch(readFileSync(join(pkg, 'deploy.env'), 'utf8'), /^GITEA_DB_PASSWORD=/m)
})

test('meilisearch installer publishes and writes its endpoint', () => {
  const pkg = packageCopy()
  writeDeployEnv(pkg)
  const fake = fakeTools(pkg)
  writeFileSync(join(pkg, 'components/meilisearch/meilisearch.env'), 'MEILISEARCH_PUBLISH=127.0.0.1:27700\n')
  const result = run(pkg, join(pkg, 'components/meilisearch/install.sh'), fake.env)
  assert.equal(result.status, 0, result.stderr)
  assert.match(readFileSync(join(pkg, 'fake.files'), 'utf8'), /127\.0\.0\.1:27700:7700/)
  const endpoint = readFileSync(join(pkg, 'data/endpoints/meilisearch.env'), 'utf8')
  assert.match(endpoint, /^MEILISEARCH_URL=http:\/\/beecodeai-meilisearch-smoke:7700$/m)
  assert.match(endpoint, /^MEILISEARCH_INDEX=tasks$/m)
})

test('server installer uses external Meili/DB, supports an extra network and clears Gitea keys without an endpoint', () => {
  const pkg = packageCopy()
  writeDeployEnv(pkg, ['GITEA_URL=http://old', 'GITEA_SERVICE_TOKEN=old-token'])
  artifact(pkg)
  const fake = fakeTools(pkg)
  writeFileSync(join(pkg, 'components/server/server.env'), [
    'SERVER_DATABASE_URL=postgresql://user:TEST_ONLY_FAKE_pw@db.internal:5432/beecodeai',
    'SERVER_EXTRA_NETWORK=shared-db',
    'MEILISEARCH_URL=http://meili.internal:7700',
    'MEILISEARCH_API_KEY=external-key',
    'MEILISEARCH_INDEX=tasks',
  ].join('\n') + '\n')
  let result = run(pkg, join(pkg, 'components/server/install.sh'), fake.env)
  assert.equal(result.status, 0, result.stderr)
  let env = readFileSync(join(pkg, 'deploy.env'), 'utf8')
  assert.match(env, /^GITEA_URL=$/m)
  assert.match(env, /^GITEA_SERVICE_TOKEN=$/m)
  assert.match(env, /^MEILISEARCH_URL=http:\/\/meili.internal:7700$/m)
  assert.match(readFileSync(join(pkg, 'data/server-runtime.env'), 'utf8'), /db\.internal:5432\/beecodeai/)
  const files = readFileSync(join(pkg, 'fake.files'), 'utf8')
  assert.match(files, /name: shared-db/)
  assert.match(files, /- extra/)

  mkdirSync(join(pkg, 'data/endpoints'), { recursive: true })
  writeFileSync(join(pkg, 'data/endpoints/gitea.env'), 'GITEA_URL=http://gitea\nGITEA_SERVICE_TOKEN=new-token\nGITEA_OIDC_CLIENT_SECRET=oidc-secret\n')
  result = run(pkg, join(pkg, 'components/server/install.sh'), fake.env)
  assert.equal(result.status, 0, result.stderr)
  env = readFileSync(join(pkg, 'deploy.env'), 'utf8')
  assert.match(env, /^GITEA_URL=http:\/\/gitea$/m)
  assert.match(env, /^GITEA_SERVICE_TOKEN=new-token$/m)
  const rendered = readFileSync(join(pkg, 'components/server/.env'), 'utf8')
  assert.match(rendered, /^GITEA_URL=http:\/\/gitea$/m)
  assert.match(rendered, /^GITEA_SERVICE_TOKEN=new-token$/m)
  assert.match(rendered, /^GITEA_SSO_SOURCE_NAME=beecodeai$/m)
  assert.match(rendered, /^OIDC_CLIENT_ID=beecodeai$/m)
  assert.match(rendered, /^OIDC_CLIENT_SECRET=oidc-secret$/m)
})

test('gitea installer writes the OIDC source even before Server starts', () => {
  const pkg = packageCopy()
  writeDeployEnv(pkg)
  artifact(pkg)
  const fake = fakeTools(pkg)
  let result = run(pkg, join(pkg, 'components/gitea/install.sh'), fake.env)
  assert.equal(result.status, 0, result.stderr)
  assert.match(readFileSync(join(pkg, 'fake.log'), 'utf8'), /INSERT INTO login_source/)
  const endpoint = readFileSync(join(pkg, 'data/endpoints/gitea.env'), 'utf8')
  assert.match(endpoint, /^GITEA_URL=http:\/\/10\.1\.2\.3:13300$/m)
  assert.match(endpoint, /^GITEA_SERVICE_TOKEN=faketoken$/m)

  writeFileSync(join(pkg, 'deploy.env'), readFileSync(join(pkg, 'deploy.env'), 'utf8').replace('PUBLIC_URL=http://10.1.2.3:19630', 'PUBLIC_URL=http://127.0.0.1:19630'))
  writeFileSync(join(pkg, 'fake.log'), '')
  result = run(pkg, join(pkg, 'components/gitea/install.sh'), fake.env)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /OIDC skipped: Server URL is loopback/)

})

test('gitea installer creates the login source from a fresh package without Server', () => {
  const pkg = packageCopy()
  writeDeployEnv(pkg)
  const fake = fakeTools(pkg)
  writeFileSync(join(fake.state, 'server-missing'), '')
  const result = run(pkg, join(pkg, 'components/gitea/install.sh'), fake.env)
  assert.equal(result.status, 0, result.stderr)
  assert.match(readFileSync(join(pkg, 'fake.log'), 'utf8'), /INSERT INTO login_source/)
  assert.match(readFileSync(join(pkg, 'data/endpoints/gitea.env'), 'utf8'), /^GITEA_URL=http:\/\/10\.1\.2\.3:13300$/m)
})

test('gitea installer opens the first-install window and records Actions off', () => {
  const pkg = packageCopy()
  writeDeployEnv(pkg)
  artifact(pkg)
  const fake = fakeTools(pkg)
  const result = run(pkg, join(pkg, 'components/gitea/install.sh'), fake.env)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /password window=1 reason=first-install/)
  assert.match(readFileSync(join(pkg, 'components/gitea/.env'), 'utf8'), /^GITEA_PASSWORD_SIGNIN_ENABLED=true$/m)
  assert.match(readFileSync(join(pkg, 'data/endpoints/gitea.env'), 'utf8'), /^GITEA_ACTIONS_ENABLED=0$/m)
})

test('gitea installer opens the migration window for local users and respects explicit 0', () => {
  const pkg = packageCopy()
  writeDeployEnv(pkg)
  artifact(pkg)
  const fake = fakeTools(pkg)
  writeFileSync(join(fake.state, 'upgrade'), '')
  let result = run(pkg, join(pkg, 'components/gitea/install.sh'), fake.env)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /password window=1 reason=local-users/)

  writeFileSync(join(pkg, 'components/gitea/gitea.env'), 'GITEA_PASSWORD_SIGNIN_ENABLED=0\n')
  result = run(pkg, join(pkg, 'components/gitea/install.sh'), fake.env)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /password window=0 reason=explicit/)
  assert.match(result.stderr, /GITEA_PASSWORD_SIGNIN_ENABLED=0 with local-users/)
})

test('gitea installer fails when the window query fails', () => {
  const pkg = packageCopy()
  writeDeployEnv(pkg)
  artifact(pkg)
  const fake = fakeTools(pkg)
  writeFileSync(join(fake.state, 'window-fail'), '')
  const result = run(pkg, join(pkg, 'components/gitea/install.sh'), fake.env)
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /cannot query the Gitea database for the password window/)
})

test('gitea installer deactivates instance tokens even when the count query fails', () => {
  const pkg = packageCopy()
  writeDeployEnv(pkg)
  artifact(pkg)
  const fake = fakeTools(pkg)
  writeFileSync(join(fake.state, 'count-fail'), '')
  const result = run(pkg, join(pkg, 'components/gitea/install.sh'), fake.env)
  assert.equal(result.status, 0, result.stderr)
  const log = readFileSync(join(pkg, 'fake.log'), 'utf8')
  assert.match(log, /UPDATE action_runner_token SET is_active = false/)
  assert.match(log, /DELETE FROM action_runner/)
})

test('gitea-runner refuses to install when the VM boundary cannot be verified', () => {
  const pkg = packageCopy()
  writeDeployEnv(pkg)
  const fake = fakeTools(pkg)
  for (const tool of ['bash', 'dirname', 'mkdir', 'chmod', 'cat', 'sed', 'tr', 'head', 'seq', 'sleep', 'basename', 'printenv']) {
    const resolved = spawnSync('bash', ['-lc', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim()
    if (resolved) symlinkSync(resolved, join(fake.bin, tool))
  }
  writeFileSync(
    join(fake.bin, 'id'),
    '#!/usr/bin/env bash\nif [ "${1:-}" = "-u" ]; then echo 0; else exec /usr/bin/id "$@"; fi\n',
    { mode: 0o755 },
  )
  const env = { ...fake.env, PATH: fake.bin }
  let result = run(pkg, join(pkg, 'components/gitea-runner/install.sh'), env)
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /systemd-detect-virt is required/)

  result = run(pkg, join(pkg, 'components/gitea-runner/install.sh'), { ...env, GITEA_RUNNER_ALLOW_NON_VM: '1' })
  assert.match(result.stderr, /the VM boundary is not verified/)
})

test('server installer generates the runner token only when Actions is on and keeps manual files', () => {
  const pkg = packageCopy()
  writeDeployEnv(pkg)
  artifact(pkg)
  const fake = fakeTools(pkg)
  writeFileSync(join(pkg, 'components/server/server.env'), [
    'SERVER_DATABASE_URL=postgresql://user:TEST_ONLY_FAKE_pw@db.internal:5432/beecodeai',
    'MEILISEARCH_URL=http://meili.internal:7700',
    'MEILISEARCH_API_KEY=external-key',
    'MEILISEARCH_INDEX=tasks',
  ].join('\n') + '\n')
  mkdirSync(join(pkg, 'data/endpoints'), { recursive: true })
  const endpoint = join(pkg, 'data/endpoints/gitea.env')
  writeFileSync(endpoint, 'GITEA_URL=http://gitea\nGITEA_SERVICE_TOKEN=svc\nGITEA_ACTIONS_ENABLED=1\n')
  let result = run(pkg, join(pkg, 'components/server/install.sh'), fake.env)
  assert.equal(result.status, 0, result.stderr)
  assert.match(readFileSync(join(pkg, 'fake.log'), 'utf8'), /RUNNER_TOKEN_RUN/)

  writeFileSync(endpoint, 'GITEA_URL=http://gitea\nGITEA_SERVICE_TOKEN=svc\nGITEA_ACTIONS_ENABLED=0\n')
  const generated = join(pkg, 'data/endpoints/gitea-runner-registration.env')
  writeFileSync(generated, '# generated by beecodeai-server-install\nGITEA_RUNNER_ORG=beecodeai\n')
  result = run(pkg, join(pkg, 'components/server/install.sh'), fake.env)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(existsSync(generated), false)

  writeFileSync(generated, 'GITEA_RUNNER_REGISTRATION_TOKEN=manual\n')
  result = run(pkg, join(pkg, 'components/server/install.sh'), fake.env)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(existsSync(generated), true)
  assert.match(result.stderr, /left .* untouched/)
})

test('documentation and scripts no longer contain old commands or removed flags', () => {
  const files = [
    'deploy/enterprise/deploy.sh',
    'deploy/enterprise/components/lib/common.sh',
    'deploy/enterprise/components/postgres/install.sh',
    'deploy/enterprise/components/meilisearch/install.sh',
    'deploy/enterprise/components/server/install.sh',
    'deploy/enterprise/components/gitea/install.sh',
    'deploy/enterprise/components/gitea/README.md',
    'deploy/enterprise/deploy.env.example',
    'deploy/release.mjs',
    'docs/enterprise-runbook.md',
    'docs/server-install.md',
    'deploy/provision/modules/60-enterprise.sh',
  ]
  for (const file of files) {
    const text = readFileSync(join(repo, file), 'utf8')
    assert.doesNotMatch(text, /\.\/deploy\.sh install\b/, file)
    assert.doesNotMatch(text, /components\/[a-z]+\/install\.sh install\b/, file)
    assert.doesNotMatch(text, /--with-gitea\b/, file)
    assert.doesNotMatch(text, /--reset-password\b/, file)
    assert.doesNotMatch(text, /--clear-gitea\b/, file)
    assert.doesNotMatch(text, /--database-host\b/, file)
    assert.doesNotMatch(text, /预置 Gitea URL|seeded|App Git 页配置|App Git 页手工|Server 先起/, file)
  }
})

test('provision writes the package deploy.env and runs no-arg deploy.sh', () => {
  const text = readFileSync(join(repo, 'deploy/provision/modules/60-enterprise.sh'), 'utf8')
  assert.match(text, /DATA_DIR="\$PKG_DIR\/data"/)
  assert.match(text, /DEPLOY_ENV="\$PKG_DIR\/deploy\.env"/)
  assert.match(text, /sudo \.\/deploy\.sh\s*\)/)
  assert.doesNotMatch(text, /deploy\.sh install/)
})
