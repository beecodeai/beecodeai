import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  assertCompleteReport,
  loadAcceptanceEnvironment,
  parseArguments,
  redactText,
} from './p2-functional-acceptance.mjs'

test('parseArguments requires the absolute profile and GitHub repository', () => {
  assert.deepEqual(
    parseArguments([
      '--acceptance-env-file=/secure/acceptance.env',
      '--github-repo=owner/repo',
    ]),
    { acceptanceEnvFile: '/secure/acceptance.env', githubRepo: 'owner/repo' },
  )
  assert.throws(() => parseArguments(['--github-repo=owner/repo']), /acceptance-env-file is required/)
  assert.throws(
    () =>
      parseArguments([
        '--acceptance-env-file=relative.env',
        '--github-repo=owner/repo',
      ]),
    /must be absolute/,
  )
  assert.throws(
    () =>
      parseArguments([
        '--acceptance-env-file=/secure/acceptance.env',
        '--github-repo=owner/repo',
        '--skip-heavy',
      ]),
    /Unknown argument/,
  )
})

test('loadAcceptanceEnvironment rejects broad permissions and unknown keys', async () => {
  const root = await mkdtemp(join(tmpdir(), 'p2-env-'))
  const profile = join(root, 'acceptance.env')
  await writeFile(profile, 'ACCEPTANCE_ANTHROPIC_API_KEY=secret\n', { mode: 0o600 })
  assert.deepEqual(await loadAcceptanceEnvironment(profile), {
    ACCEPTANCE_ANTHROPIC_API_KEY: 'secret',
  })
  await chmod(profile, 0o644)
  await assert.rejects(loadAcceptanceEnvironment(profile), /permissions must not exceed 0600/)
  await chmod(profile, 0o600)
  await writeFile(profile, 'UNEXPECTED=value\n')
  await assert.rejects(loadAcceptanceEnvironment(profile), /Unknown acceptance environment key/)
})

test('report requires exactly the frozen eight scenarios and redacts every secret', () => {
  const report = {
    scenarios: [1, 2, 3, 4, 5, 6, 8, 10].map((id) => ({ id, ok: true })),
    cleanup: { ok: true },
    secretScan: { ok: true },
  }
  assert.equal(assertCompleteReport(report), report)
  assert.throws(
    () => assertCompleteReport({ ...report, scenarios: report.scenarios.slice(1) }),
    /exactly 1,2,3,4,5,6,8,10/,
  )
  assert.equal(redactText('before secret-a after secret-b', ['secret-a', 'secret-b']), 'before [REDACTED] after [REDACTED]')
})

test('stopChildProcessGroup terminates a detached leader and its grandchild', async () => {
  const { spawn } = await import('node:child_process')
  const { readFile, rm } = await import('node:fs/promises')
  const { stopChildProcessGroup } = await import('./p2-acceptance/environment.mjs')
  const root = await mkdtemp(join(tmpdir(), 'p2-process-group-'))
  const pidFile = join(root, 'pids')
  const child = spawn(
    process.execPath,
    [
      '-e',
      `const {spawn}=require('node:child_process');const fs=require('node:fs');const c=spawn('sleep',['60']);fs.writeFileSync(${JSON.stringify(pidFile)},process.pid+' '+c.pid);setInterval(()=>{},1000)`,
    ],
    { detached: true, stdio: 'ignore' },
  )
  try {
    let pids
    for (let i = 0; i < 100; i += 1) {
      try {
        pids = (await readFile(pidFile, 'utf8')).trim().split(' ').map(Number)
        break
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
    assert(pids)
    await stopChildProcessGroup(child)
    for (const pid of pids) {
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    }
  } finally {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {}
    await rm(root, { recursive: true, force: true })
  }
})

test('acceptance cgroup delegates required controllers to a daemon subgroup', async () => {
  const { createAcceptanceCgroup } = await import('./p2-acceptance/environment.mjs')
  const group = await createAcceptanceCgroup(`test-${process.pid}`)
  try {
    const { readFile } = await import('node:fs/promises')
    const controllers = new Set((await readFile(`${group.root}/cgroup.controllers`, 'utf8')).trim().split(/\s+/))
    for (const controller of ['cpu', 'io', 'memory', 'pids']) assert(controllers.has(controller))
    assert.match(await readFile(`${group.root}/cgroup.subtree_control`, 'utf8'), /cpu/)
    assert.match(group.daemonProcs, /\/daemon\/cgroup\.procs$/)
  } finally {
    await group.cleanup()
  }
})

test('acceptance cgroup cleanup kills populated descendant groups before removal', async () => {
  const { spawn } = await import('node:child_process')
  const { mkdir, readFile, rmdir, writeFile } = await import('node:fs/promises')
  const { createAcceptanceCgroup } = await import('./p2-acceptance/environment.mjs')
  const group = await createAcceptanceCgroup(`cleanup-${process.pid}`)
  const workload = join(group.root, 'workload')
  await mkdir(workload)
  const child = spawn('sleep', ['60'], { stdio: 'ignore' })
  try {
    await writeFile(join(workload, 'cgroup.procs'), String(child.pid))
    assert.match(await readFile(join(workload, 'cgroup.events'), 'utf8'), /^populated 1$/m)
    await group.cleanup()
    assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' })
    await assert.rejects(readFile(join(group.root, 'cgroup.events')), { code: 'ENOENT' })
  } finally {
    try { process.kill(child.pid, 'SIGKILL') } catch {}
    await writeFile(join(group.root, 'cgroup.kill'), '1').catch(() => undefined)
    for (let i = 0; i < 100; i += 1) {
      const events = await readFile(join(group.root, 'cgroup.events'), 'utf8').catch(() => 'populated 0')
      if (/^populated 0$/m.test(events)) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    await rmdir(workload).catch(() => undefined)
    await rmdir(group.daemon).catch(() => undefined)
    await rmdir(group.root).catch(() => undefined)
  }
})

test('P2 Provider profiles map approved acceptance keys to real protocol endpoints', async () => {
  const { buildProviderProfiles } = await import('./p2-acceptance/scenario-8.mjs')
  const profiles = buildProviderProfiles({
    ACCEPTANCE_ANTHROPIC_API_KEY: 'anthropic-secret',
    ACCEPTANCE_OPENAI_API_KEY: 'openai-secret',
    ACCEPTANCE_OPENAI_RESPONSE_API_KEY: 'response-secret',
  }, 'st6-test')
  assert.deepEqual(profiles.anthropic, {
    id: 'st6-test-anthropic',
    protocol: 'Anthropic',
    env: {
      ANTHROPIC_AUTH_TOKEN: 'anthropic-secret',
      ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
      ANTHROPIC_MODEL: 'deepseek-v4-pro[1m]',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-v4-pro[1m]',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-v4-flash[1m]',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-v4-pro[1m]',
    },
  })
  assert.equal(profiles.openai.env.OPENAI_API_KEY, 'openai-secret')
  assert.equal(profiles.openai.env.OPENAI_BASE_URL, 'https://api.deepseek.com/v1')
  assert.equal(profiles.openaiResponses.env.OPENAI_API_KEY, 'response-secret')
  assert.equal(profiles.openaiResponses.env.OPENAI_BASE_URL, 'https://token-plan-cn.xiaomimimo.com/v1')
  assert.equal(profiles.openaiResponses.env.OPENAI_MODEL, 'mimo-v2.5-pro[1m]')
})

test('acceptance HOME exposes GitHub auth at login-shell default paths', async () => {
  const { prepareAcceptanceGitHubHome } = await import('./p2-acceptance/environment.mjs')
  assert.equal(typeof prepareAcceptanceGitHubHome, 'function')
  const root = await mkdtemp(join(tmpdir(), 'p2-github-home-'))
  try {
    const source = join(root, 'source-gh')
    const home = join(root, 'home')
    const { mkdir, readFile, stat } = await import('node:fs/promises')
    await mkdir(source)
    const hosts = 'github.com:\n  oauth_token: acceptance-canary\n'
    await writeFile(join(source, 'hosts.yml'), hosts, { mode: 0o600 })

    await prepareAcceptanceGitHubHome(home, { sourceGhConfigDir: source })

    assert.equal(await readFile(join(home, '.config', 'gh', 'hosts.yml'), 'utf8'), hosts)
    assert.equal((await stat(join(home, '.config', 'gh', 'hosts.yml'))).mode & 0o777, 0o600)
    assert.match(
      await readFile(join(home, '.gitconfig'), 'utf8'),
      /helper = !\/usr\/bin\/gh auth git-credential/,
    )
    assert.equal((await stat(join(home, '.gitconfig'))).mode & 0o777, 0o600)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
