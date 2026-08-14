import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { daemonRoot } from '../p2-acceptance/environment.mjs'
import { buildProviderProfiles } from '../p2-acceptance/scenario-8.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const unique = () => `st7-${process.pid}-${Date.now().toString(36)}`

async function waitFor(label, operation, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      return await operation()
    } catch (error) {
      lastError = error
      await sleep(100)
    }
  }
  throw new Error(`${label} timed out: ${lastError instanceof Error ? lastError.message : lastError}`)
}

export function runCompiledCli(env, args, { context, extraEnv = {}, terminateAfterMs } = {}) {
  const full = [join(daemonRoot, 'dist/cli/index.js'), '--json']
  if (context) full.push('--session-context', context)
  full.push(...args)
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, full, {
      cwd: daemonRoot,
      env: {
        ...process.env,
        BEECODEAI_DIR: join(env.root, 'daemon'),
        HOME: join(env.root, 'home'),
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk))
    const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000)
    const terminate = terminateAfterMs ? setTimeout(() => child.kill('SIGTERM'), terminateAfterMs) : null
    child.once('error', reject)
    child.once('close', (status, signal) => {
      clearTimeout(timeout)
      if (terminate) clearTimeout(terminate)
      resolve({ status, signal, stdout: stdout.trim(), stderr: stderr.trim() })
    })
  })
}

export function parseCliJsonOutput(text) {
  if (!text) return null
  return JSON.parse(text)
}

function parseCliOutput(text) {
  if (!text) return null
  try {
    return parseCliJsonOutput(text)
  } catch {
    return text
  }
}

async function prepareManagedSession(env, prefix) {
  const repoId = `${prefix}-repo`
  const agentId = `${prefix}-executor`
  const task = (
    await env.rpc('task/create', {
      repoId,
      title: `${prefix} CLI matrix`,
      description: '先回复 ready。收到 ST7_INTERRUPT 后，必须使用 Bash 执行 sleep 60，等待中不要回复。',
    })
  ).body
  await env.rpc('task/updateAgents', {
    id: task.id,
    changes: [
      { action: 'assign_agent', agentId },
      { action: 'assign_role', role: 'executor', toAgentId: agentId },
    ],
  })
  const session = await waitFor('managed CLI matrix Session', async () => {
    const items = (await env.rpc('session/list', { taskId: task.id, agentId })).body.items
    const active = items.find((item) => item.desiredState === 'active')
    if (!active) throw new Error('active Session missing')
    if (active.lastStatus === 'failed') throw new Error('managed Session failed')
    return active
  })
  return {
    repoId,
    agentId,
    task,
    session,
    context: env.encodeSessionContext({ sessionId: session.id, agentId, taskId: task.id }),
  }
}

function resultRecord(id, command, result, expectedCode) {
  const error = result.status === 0 ? null : parseCliJsonOutput(result.stderr)
  if (expectedCode) {
    if (error?.code !== expectedCode) {
      throw new Error(`${id} expected ${expectedCode}, got ${result.status} ${result.stderr}`)
    }
  } else if (result.status !== 0) {
    throw new Error(`${id} failed: ${result.stderr || result.stdout}`)
  }
  return {
    id,
    ok: true,
    command,
    exitCode: result.status,
    signal: result.signal,
    responseShape: result.status === 0 ? typeof parseCliOutput(result.stdout) : 'error',
    errorCode: error?.code ?? null,
  }
}

export async function runCliMatrix(env, { githubScenario, acceptedEnvironment } = {}) {
  const prefix = unique()
  await env.rpc('repo/create', {
    id: `${prefix}-repo`,
    repoType: 'git',
    gitUrl: 'https://github.com/octocat/Hello-World.git',
    branch: 'master',
  })
  const provider = buildProviderProfiles(acceptedEnvironment, `${prefix}-provider`).anthropic
  await env.rpc('modelProvider/create', { id: provider.id, env: provider.env })
  await env.rpc('agent/create', {
    id: `${prefix}-executor`,
    computerId: env.computerId,
    runtimeType: 'claude',
    providerId: provider.id,
  })
  const managed = await prepareManagedSession(env, prefix)
  const records = []
  const run = async (id, args, options = {}) => {
    const result = await runCompiledCli(env, args, {
      context: options.context === undefined ? managed.context : options.context,
      extraEnv: options.extraEnv,
      terminateAfterMs: options.terminateAfterMs,
    })
    records.push(resultRecord(id, args.join(' '), result, options.expectedCode))
    return parseCliOutput(result.stdout || result.stderr)
  }

  const createdAgent = `${prefix}-created-agent`
  await run('cli:agent.ts:agent-list', ['agent', 'list'])
  await run('cli:agent.ts:agent-get', ['agent', 'get', '--id', managed.agentId])
  const createdAgentResult = await run('cli:agent.ts:agent-create', [
    'agent',
    'create',
    '--id',
    createdAgent,
    '--computer-id',
    env.computerId,
    '--runtime-type',
    'codebuddy',
    '--display-name',
    'ST7 created',
  ])
  if (
    createdAgentResult.computerId !== env.computerId ||
    createdAgentResult.runtimeType !== 'codebuddy'
  ) {
    throw new Error('agent create response lost canonical Computer/Runtime ownership')
  }
  await run('cli:agent.ts:agent-update', ['agent', 'update', '--id', createdAgent, '--description', 'updated'])

  const collection = await run('cli:collection.ts:collection-create', [
    'collection',
    'create',
    '--name',
    `${prefix} collection`,
    '--repo-ids',
    managed.repoId,
  ])
  await run('cli:collection.ts:collection-list', ['collection', 'list'])
  await run('cli:collection.ts:collection-get', ['collection', 'get', '--id', String(collection.id)])
  await run('cli:collection.ts:collection-update', [
    'collection',
    'update',
    '--id',
    String(collection.id),
    '--name',
    `${prefix} updated`,
  ])

  await run('cli:comment.ts:comment-create', [
    'comment',
    'create',
    '--task-id',
    managed.task.id,
    '--content',
    `${prefix} compiled CLI comment`,
  ])
  await run('cli:comment.ts:comment-list', ['comment', 'list', '--task-id', managed.task.id])

  const configRoot = await mkdtemp(join(tmpdir(), 'st7-config-'))
  const configEnv = { HOME: configRoot, BEECODEAI_DIR: join(configRoot, 'data') }
  await run('cli:config.ts:config-set-computer', [
    'config',
    'set-computer',
    '--computer-id',
    env.computerId,
    '--server-url',
    env.serverUrl,
  ], { context: null, extraEnv: configEnv })
  await run('cli:config.ts:config-get', ['config', 'get'], { context: null, extraEnv: configEnv })
  await rm(configRoot, { recursive: true, force: true })

  const credentialId = `${prefix}-credential`
  const envFile = join(env.root, 'credential.env')
  await writeFile(envFile, 'ST7_ACCEPTANCE_VALUE=redacted-fixture\n', { mode: 0o600 })
  await run('cli:credential.ts:credential-create', [
    'credential',
    'create',
    '--id',
    credentialId,
    '--name',
    'ST7 credential',
    '--env-file',
    envFile,
  ])
  await run('cli:credential.ts:credential-list', ['credential', 'list'])
  await run('cli:credential.ts:credential-get', ['credential', 'get', '--id', credentialId])
  await run('cli:credential.ts:credential-update', [
    'credential',
    'update',
    '--id',
    credentialId,
    '--description',
    'updated',
  ])

  const providerId = `${prefix}-provider`
  await run('cli:model-provider.ts:model-provider-create', [
    'model-provider',
    'create',
    '--id',
    providerId,
    '--env',
    '{}',
  ])
  await run('cli:model-provider.ts:model-provider-list', ['model-provider', 'list'])
  await run('cli:model-provider.ts:model-provider-get', ['model-provider', 'get', '--id', providerId])
  await run('cli:model-provider.ts:model-provider-update', [
    'model-provider',
    'update',
    '--id',
    providerId,
    '--env',
    '{}',
    '--order',
    '7',
  ])

  const memoryState = await run('cli:memory.ts:memory-add', ['memory', 'add', '--content', `${prefix} memory`])
  const memoryId = memoryState.active?.at(-1)?.id ?? memoryState.items?.at(-1)?.id
  if (!memoryId) throw new Error('memory add did not return an ID')
  await run('cli:memory.ts:memory-list', ['memory', 'list'])
  await run('cli:memory.ts:memory-reinforce', ['memory', 'reinforce', '--id', String(memoryId)])
  await run('cli:memory.ts:memory-edit', ['memory', 'edit', '--id', String(memoryId), '--content', `${prefix} edited`])
  await run('cli:memory.ts:memory-forget', ['memory', 'forget', '--id', String(memoryId)])

  const cliTargets = githubScenario?.evidence?.cliTargets
  if (!cliTargets?.viewUrl || !cliTargets?.mergeUrl) {
    throw new Error('GitHub scenario did not return compiled CLI targets')
  }
  await run('cli:pr.ts:pr-view', ['pr', 'view', '--url', cliTargets.viewUrl])
  await run('cli:pr.ts:pr-merge', ['pr', 'merge', '--url', cliTargets.mergeUrl])

  const repoId = `${prefix}-created-repo`
  await run('cli:repo.ts:repo-create', [
    'repo',
    'create',
    '--id',
    repoId,
    '--git-url',
    'https://github.com/octocat/Hello-World.git',
    '--branch',
    'master',
  ])
  await run('cli:repo.ts:repo-list', ['repo', 'list'])
  await run('cli:repo.ts:repo-get', ['repo', 'get', '--id', repoId])
  await run('cli:repo.ts:repo-update', ['repo', 'update', '--id', repoId, '--description', 'updated'])

  await run('cli:runtime.ts:runtime-info', ['runtime', 'info'])
  await run('cli:runtime.ts:runtime-list-models', ['runtime', 'list-models', '--runtime-type', 'codebuddy'])
  await run('cli:daemon-resource.ts:daemon-resource', ['daemon', 'resource'])
  await run('cli:usage.ts:usage', ['usage', '--days', '7'])

  await run('cli:heavy.ts:heavy-start', ['heavy', 'start', `${prefix}-heavy`, '--', 'sleep', '60'])
  await run('cli:heavy.ts:heavy-ls', ['heavy', 'ls'])
  await run('cli:heavy.ts:heavy-stop', ['heavy', 'stop', `${prefix}-heavy`])

  await run('cli:internal.ts:internal-guard', ['internal', 'guard', 'git', 'status'])

  await run('cli:session.ts:session-list', ['session', 'list', '--task-id', managed.task.id])
  await run('cli:session.ts:session-get', ['session', 'get', '--id', managed.session.id])
  await run('cli:session.ts:session-messages', ['session', 'messages', '--id', managed.session.id])
  await run('cli:session.ts:session-git-status', ['session', 'git-status', '--id', managed.session.id])
  await run('cli:session.ts:session-context-usage', ['session', 'context-usage', '--id', managed.session.id])
  await env.rpc('comment/create', {
    taskId: managed.task.id,
    content: 'ST7_INTERRUPT：现在使用 Bash 执行 sleep 60。',
  })
  await waitFor('managed Session running before interrupt', async () => {
    const current = (await env.rpc('session/get', { id: managed.session.id })).body
    if (current.lastStatus !== 'turn_running') throw new Error(`lastStatus=${current.lastStatus}`)
    return current
  })
  await run('cli:session.ts:session-interrupt', ['session', 'interrupt', '--id', managed.session.id])
  await waitFor('managed Session idle after interrupt', async () => {
    const current = (await env.rpc('session/get', { id: managed.session.id })).body
    if (current.lastStatus === 'turn_running') throw new Error('turn still running')
    return current
  })

  const taskA = await run('cli:task.ts:task-create', [
    'task',
    'create',
    '--repo-id',
    managed.repoId,
    '--title',
    `${prefix} task A`,
  ])
  const taskB = (await env.rpc('task/create', { repoId: managed.repoId, title: `${prefix} task B` })).body
  const targetRepo = `${prefix}-target-repo`
  await env.rpc('repo/create', {
    id: targetRepo,
    repoType: 'git',
    gitUrl: 'https://github.com/octocat/Hello-World.git',
    branch: 'master',
  })
  await run('cli:task.ts:task-list', ['task', 'list', '--repo-id', managed.repoId])
  await run('cli:task.ts:task-get', ['task', 'get', '--id', taskA.id])
  await run('cli:task.ts:task-update', ['task', 'update', '--id', taskA.id, '--title', `${prefix} task updated`])
  await run('cli:task.ts:task-auto-follow-up', ['task', 'auto-follow-up', '--id', taskA.id, '--disable'])
  await run('cli:task.ts:task-update-agents', ['task', 'update-agents', '--id', taskA.id, '--executor', createdAgent])
  await run('cli:task.ts:task-link', ['task', 'link', '--id', taskA.id, '--related-id', taskB.id])
  await run('cli:task.ts:task-copy', ['task', 'copy', '--id', taskA.id, '--target-repo-id', targetRepo])
  await run('cli:task.ts:task-events', ['task', 'events', '--id', taskA.id])
  const recurring = (
    await env.rpc('task/create', {
      repoId: managed.repoId,
      title: `${prefix} recurring`,
      isRecurring: true,
      recurrenceRule: 'FREQ=DAILY',
      dtstart: Date.now() + 86_400_000,
    })
  ).body
  await run('cli:task.ts:task-trigger', ['task', 'trigger', '--id', recurring.id])
  await run('cli:task.ts:task-close', ['task', 'close', '--id', taskA.id])
  await run('cli:task.ts:task-reopen', ['task', 'reopen', '--id', taskA.id])

  const attachmentPath = join(env.root, 'st7-attachment.txt')
  const downloadPath = join(env.root, 'st7-attachment-download.txt')
  await writeFile(attachmentPath, `${prefix} attachment bytes\n`, { mode: 0o600 })
  const attachment = await run('cli:upload.ts:attachment-upload', ['attachment', 'upload', '--file', attachmentPath])
  await run('cli:upload.ts:attachment-get', ['attachment', 'get', '--id', attachment.id])
  await run('cli:upload.ts:attachment-download', [
    'attachment',
    'download',
    '--ref',
    attachment.attachmentRef,
    '--output',
    downloadPath,
  ])
  if ((await readFile(downloadPath, 'utf8')) !== (await readFile(attachmentPath, 'utf8'))) {
    throw new Error('attachment download bytes differ')
  }
  await run('cli:upload.ts:attachment-delete', ['attachment', 'delete', '--id', attachment.id])

  const adapter = await mkdtemp(join(tmpdir(), 'st7-systemctl-'))
  const log = join(adapter, 'calls.log')
  for (const [name, body] of Object.entries({
    sudo: '#!/usr/bin/env bash\necho "sudo:$*" >> "$ST7_SYSTEM_LOG"\ncase "$1" in\n  systemctl) shift; exec systemctl "$@" ;;\n  rm) exit 0 ;;\n  *) exit 64 ;;\nesac\n',
    systemctl: '#!/usr/bin/env bash\necho "systemctl:$*" >> "$ST7_SYSTEM_LOG"\nif [[ "$1" == "is-active" ]]; then echo active; fi\nif [[ "$1" == "show" ]]; then echo "{ argv[]=/usr/bin/node daemon run --port $PORT ; }"; fi\nexit 0\n',
    journalctl: '#!/usr/bin/env bash\necho "journalctl:$*" >> "$ST7_SYSTEM_LOG"\necho "st7 journal"\n',
  })) {
    const path = join(adapter, name)
    await writeFile(path, body, { mode: 0o700 })
    await chmod(path, 0o700)
  }
  const adapterEnv = {
    PATH: `${adapter}:${process.env.PATH}`,
    ST7_SYSTEM_LOG: log,
    BEECODEAI_PORT: String(env.daemonPort),
    PORT: String(env.daemonPort),
  }
  await run('cli:daemon.ts:daemon-service-file', [
    'daemon',
    '_service-file',
    '--cwd',
    daemonRoot,
    '--home',
    join(env.root, 'home'),
    '--node',
    process.execPath,
    '--user',
    'ubuntu',
    '--group',
    'ubuntu',
  ], { context: null, extraEnv: adapterEnv })
  for (const command of ['start', 'stop', 'restart', 'status', 'logs', 'uninstall']) {
    await run(`cli:daemon.ts:daemon-${command}`, ['daemon', command], {
      context: null,
      extraEnv: adapterEnv,
    })
  }
  await rm(adapter, { recursive: true, force: true })

  const runPort = env.webappPort + 1000 < 65535 ? env.webappPort + 1000 : env.webappPort - 1000
  const daemonRun = await runCompiledCli(env, ['daemon', 'run', '--port', String(runPort)], {
    context: null,
    extraEnv: {
      BEECODEAI_ENV: 'acceptance',
      BEECODEAI_DIR: join(env.root, 'daemon-run'),
      HOME: join(env.root, 'daemon-run-home'),
      HOST: '127.0.0.1',
    },
    terminateAfterMs: 500,
  })
  if (daemonRun.signal !== 'SIGTERM' && daemonRun.status !== 0) {
    throw new Error(`daemon run did not terminate cleanly: ${daemonRun.stderr}`)
  }
  records.push({
    id: 'cli:daemon.ts:daemon-run',
    ok: true,
    command: `daemon run --port ${runPort}`,
    exitCode: daemonRun.status,
    signal: daemonRun.signal,
    responseShape: 'long-running-daemon',
    errorCode: null,
  })

  await run('cli:session.ts:session-cleanup', ['session', 'cleanup', '--id', managed.session.id])
  await run('cli:session.ts:session-close', ['session', 'close', '--id', 'missing-session'], {
    expectedCode: 'ObjectNotFound',
  })
  await run('cli:session.ts:session-abandon', ['session', 'abandon', '--id', 'missing-session'], {
    expectedCode: 'ObjectNotFound',
  })

  return records
}
