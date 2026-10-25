import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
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

function bash(root, script, env = {}) {
  return spawnSync('bash', ['-c', script], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, BEECODEAI_DEPLOY_TEST_ROOT: '1', ...env },
  })
}

test('deploy.sh rejects arguments, including the old install action', () => {
  const pkg = packageCopy()
  for (const arg of ['install', 'upgrade', 'status', '--help']) {
    const result = spawnSync(join(pkg, 'deploy.sh'), [arg], { encoding: 'utf8' })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /unknown argument/)
  }
})

test('component installers reject arguments', () => {
  const pkg = packageCopy()
  for (const component of ['postgres', 'meilisearch', 'server', 'gitea']) {
    const result = spawnSync(join(pkg, 'components', component, 'install.sh'), ['install'], { encoding: 'utf8' })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /unknown argument/)
  }
})

test('ensure_deploy_env creates package-local config and identity marker', () => {
  const pkg = packageCopy()
  const run = bash(pkg, '. components/lib/common.sh; ensure_deploy_env; echo "$DEPLOYMENT|$PORT|$GITEA_OIDC_SECRET|$OIDC_CLIENT_SECRET"')
  assert.equal(run.status, 0, run.stderr)
  const [deployment, port, oidc, client] = run.stdout.trim().split('|')
  assert.equal(deployment, 'default')
  assert.equal(port, '9630')
  assert.equal(oidc, client)
  assert.equal(readFileSync(join(pkg, 'data/deployment'), 'utf8').trim(), 'default')
  assert.equal(statSync(join(pkg, 'deploy.env')).mode & 0o777, 0o600)
  assert.equal(statSync(join(pkg, 'data/deployment')).mode & 0o777, 0o600)
  const env = readFileSync(join(pkg, 'deploy.env'), 'utf8')
  assert.match(env, /^DEPLOYMENT=default$/m)
  assert.match(env, /^GITEA_OIDC_SECRET=\w+$/m)
  assert.doesNotMatch(env, /^GITEA_DB_PASSWORD=/m)
})

test('ensure_deploy_env is idempotent and refuses a changed deployment after uninstall', () => {
  const pkg = packageCopy()
  assert.equal(bash(pkg, '. components/lib/common.sh; ensure_deploy_env').status, 0)
  const first = readFileSync(join(pkg, 'deploy.env'), 'utf8')
  assert.equal(bash(pkg, '. components/lib/common.sh; ensure_deploy_env').status, 0)
  const second = readFileSync(join(pkg, 'deploy.env'), 'utf8')
  const key = (text, name) => text.split('\n').find((line) => line.startsWith(name + '=')) || ''
  assert.equal(key(first, 'GITEA_OIDC_SECRET'), key(second, 'GITEA_OIDC_SECRET'))
  assert.equal(key(first, 'DB_PASSWORD'), key(second, 'DB_PASSWORD'))

  const changed = first.replace(/^DEPLOYMENT=.*$/m, 'DEPLOYMENT=erp')
  writeFileSync(join(pkg, 'deploy.env'), changed)
  const run = bash(pkg, '. components/lib/common.sh; ensure_deploy_env')
  assert.notEqual(run.status, 0)
  assert.match(run.stderr, /does not match data\/deployment/)
})

test('render_component_env gives each component its own compose project and local Gitea DB host', () => {
  const pkg = packageCopy()
  const run = bash(pkg, '. components/lib/common.sh; ensure_deploy_env; init_component_paths gitea; render_component_env; echo "$PROJECT|$NETWORK"')
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.stdout.trim(), 'beecodeai-default-gitea|beecodeai-default')
  const env = readFileSync(join(pkg, 'components/gitea/.env'), 'utf8')
  assert.match(env, /^COMPOSE_PROJECT_NAME=beecodeai-default-gitea$/m)
  assert.match(env, /^NETWORK=beecodeai-default$/m)
  assert.match(env, /^GITEA_DB_HOST=beecodeai-postgres-default$/m)
  assert.match(env, /^SERVER_NETWORK=beecodeai-default$/m)
})

test('manual component install works from a fresh package', () => {
  const pkg = packageCopy()
  const result = bash(pkg, './components/postgres/install.sh', { PATH: process.env.PATH })
  // The test environment may lack Docker; the important part is that the
  // config initializer runs before Docker and no "run deploy.sh first" gate exists.
  assert.doesNotMatch(result.stderr, /run deploy\.sh first|deploy\.env is missing/)
  assert.equal(existsSync(join(pkg, 'deploy.env')), true)
  assert.equal(existsSync(join(pkg, 'data/deployment')), true)
})

test('documentation and scripts no longer contain old install subcommands', () => {
  const files = [
    'deploy/enterprise/deploy.sh',
    'deploy/release.mjs',
    'docs/enterprise-runbook.md',
    'deploy/enterprise/components/gitea/README.md',
    'deploy/provision/modules/60-enterprise.sh',
  ]
  for (const file of files) {
    const text = readFileSync(join(repo, file), 'utf8')
    assert.doesNotMatch(text, /\.\/deploy\.sh install\b/, file)
    assert.doesNotMatch(text, /components\/[a-z]+\/install\.sh install\b/, file)
  }
})

test('provision writes the package deploy.env and runs no-arg deploy.sh', () => {
  const text = readFileSync(join(repo, 'deploy/provision/modules/60-enterprise.sh'), 'utf8')
  assert.match(text, /DATA_DIR="\$PKG_DIR\/data"/)
  assert.match(text, /DEPLOY_ENV="\$PKG_DIR\/deploy\.env"/)
  assert.match(text, /sudo \.\/deploy\.sh\s*\)/)
  assert.doesNotMatch(text, /deploy\.sh install/)
})
