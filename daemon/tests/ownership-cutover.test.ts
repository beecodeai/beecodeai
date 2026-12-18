import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Methods } from '../src/protocol'
import { createRouter } from '../src/router-setup'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = join(HERE, '../src')

const FINAL_ROUTE_MANIFEST = `
daemon/acceptance/terminateSelf
daemon/acceptance/terminateSelfGracefully
daemon/acceptance/terminateWorker
daemon/agent/modelOptions
daemon/antigravity/authCancel
daemon/antigravity/authLogout
daemon/antigravity/authStart
daemon/antigravity/authSubmitCode
daemon/codebuddy/authCancel
daemon/codebuddy/authLogout
daemon/codebuddy/authStart
daemon/codebuddy/authStatus
daemon/computer/verify
daemon/dependency/install
daemon/gitKey/generate
daemon/gitKey/status
daemon/gitea/clear
daemon/gitea/configure
daemon/gitea/status
daemon/heavy/list
daemon/heavy/start
daemon/heavy/stop
daemon/pullRequest/close
daemon/pullRequest/create
daemon/pullRequest/list
daemon/pullRequest/merge
daemon/pullRequest/status
daemon/pullRequest/update
daemon/pullRequest/view
daemon/runtime/credential
daemon/runtime/install
daemon/runtime/modelPerformanceList
daemon/runtime/modelPerformanceSummary
daemon/runtime/probe
daemon/runtime/providerSelfTest
daemon/runtime/resource
daemon/runtime/runtimeInfo
daemon/runtime/usage
daemon/runtimeWorker/attach
daemon/runtimeWorker/bootstrap
daemon/runtimeWorker/interruptUnsettled
daemon/runtimeWorker/messageCommitted
daemon/runtimeWorker/startupResult
daemon/session/abandon
daemon/session/close
daemon/session/contextUsage
daemon/session/credentialCleanup
daemon/session/credentialUse
daemon/session/ensure
daemon/session/eventsAvailable
daemon/session/gitStatus
daemon/session/interrupt
daemon/session/messages
daemon/session/messagesStream
daemon/session/readUnread
daemon/session/repoUse
daemon/session/requestReset
daemon/session/runtimeInfo
daemon/session/status
daemon/session/stop
daemon/skill/list
daemon/skill/read
daemon/usage/ccusageInstall
daemon/usage/ccusageStatus
daemon/workfile/read
daemon/workfile/validate
`
  .trim()
  .split('\n')

const FORBIDDEN_PRODUCTION_IMPORTS = [
  './handlers/agent',
  './handlers/collection',
  './handlers/comment',
  './handlers/credential',
  './handlers/memory',
  './handlers/model-provider',
  "'./handlers/pull-request'",
  './handlers/repo',
  './handlers/task',
]

describe('daemon ownership cutover', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('exposes exactly the final daemon execution route allowlist', () => {
    const methods = Object.values(Methods)
      .flatMap((module) => Object.values(module))
      .sort()
    expect(methods).toEqual(FINAL_ROUTE_MANIFEST)

    const ordinaryRoutes = FINAL_ROUTE_MANIFEST.filter(
      (method) => !method.startsWith('daemon/acceptance/'),
    )
    expect(createRouter().list()).toEqual(ordinaryRoutes)

    vi.stubEnv('BEECODEAI_ENV', 'acceptance')
    expect(
      createRouter({
        acceptanceOperations: {
          getIdentity: () => ({ computerId: 1, daemonInstanceId: 'instance-1' }),
          terminateWorker: async (sessionId) => ({ sessionId, instanceId: 'worker-1' }),
          scheduleAbnormalExit: () => {},
          scheduleGracefulExit: () => {},
        },
      }).list(),
    ).toEqual(FINAL_ROUTE_MANIFEST)
  })

  it('does not import center business handlers from the production router', () => {
    const source = readFileSync(join(SRC, 'router-setup.ts'), 'utf8')
    for (const forbidden of FORBIDDEN_PRODUCTION_IMPORTS) expect(source).not.toContain(forbidden)
  })

  it('keeps pull request operations as daemon execution routes only', () => {
    expect(Methods.pullRequest.view).toBe('daemon/pullRequest/view')
    expect(Methods.pullRequest.merge).toBe('daemon/pullRequest/merge')
    expect(Methods.pullRequest.create).toBe('daemon/pullRequest/create')
    expect(Methods.pullRequest.close).toBe('daemon/pullRequest/close')
    expect(Methods.pullRequest.update).toBe('daemon/pullRequest/update')
    expect(createRouter().list()).not.toContain('pullRequest/view')
    expect(createRouter().list()).not.toContain('pullRequest/merge')
    expect(createRouter().list()).not.toContain('pullRequest/create')
  })
})

const FORBIDDEN_CENTER_FILES = [
  'legacy/legacy-center-lifecycle.ts',
  'db/agents.ts',
  'db/collections.ts',
  'db/credentials.ts',
  'db/model-providers.ts',
  'db/pull-requests.ts',
  'db/repos.ts',
  'db/sessions.ts',
  'db/tasks.ts',
  'handlers/agent.ts',
  'handlers/collection.ts',
  'handlers/comment.ts',
  'handlers/credential.ts',
  'handlers/memory.ts',
  'handlers/model-provider.ts',
  'handlers/pull-request.ts',
  'handlers/repo.ts',
  'handlers/session.ts',
  'handlers/task.ts',
  'handlers/ws-stream.ts',
  'handlers/upload.ts',
  'client',
  'schemas/stream.ts',
  'schemas/wire-inbound/ws-stream.ts',
  'schemas/wire-outbound/ws-stream.ts',
  'stream-event-serializer.ts',
  'services/auto-follow-up-scheduler.ts',
  'services/recurring-scheduler.ts',
  'services/task-session-coordinator.ts',
]

describe('removed center production files', () => {
  it('does not retain replaced center owners as importable production modules', async () => {
    for (const path of FORBIDDEN_CENTER_FILES) expect(existsSync(join(SRC, path)), path).toBe(false)
  })
})

describe('production ownership reverse allowlist', () => {
  it('does not retain center/WS ownership vocabulary or dependencies in production sources', () => {
    const files: string[] = []
    const visit = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) visit(path)
        else if (entry.name.endsWith('.ts')) files.push(path)
      }
    }
    visit(SRC)
    const production = files.map((path) => readFileSync(path, 'utf8')).join('\n')
    // PR2 起 Daemon 自己拥有出站隧道客户端：放行 'WebSocket' 与 'http2'，
    // 仍禁 center/服务端角色的 WebSocket 所有权词（见提案 v21 §9 反向 allowlist 改写）。
    for (const forbidden of [
      '/ws/stream',
      'WebSocketServer',
      'handleUpgrade',
      'noServer',
      'global-event',
      'BEECODEAI_RECURRING_SCHEDULER',
      'BEECODEAI_AUTO_FOLLOW_UP',
      'BEECODEAI_UPLOAD_MAX_BYTES',
      'BEECODEAI_UPLOAD_TTL_MS',
    ])
      expect(production).not.toContain(forbidden)

    const shippedDocs = [join(HERE, '../README.md'), join(HERE, '../docs/message-store.md')]
      .map((path) => readFileSync(path, 'utf8'))
      .join('\n')
    for (const forbidden of [
      '/ws/stream',
      'global-event',
      'WebSocket 直连',
      'WebSocket 服务端',
      'WebSocketServer',
      'HTTP + WebSocket',
    ])
      expect(shippedDocs).not.toContain(forbidden)
    for (const removed of [
      'docs/wire-protocol-v4.2.md',
      'docs/api-contract-task-driven.md',
      'docs/multi-runtime-architecture.md',
      'docs/credential-files-design.md',
    ])
      expect(existsSync(join(HERE, '..', removed)), removed).toBe(false)

    const pkg = JSON.parse(readFileSync(join(HERE, '../package.json'), 'utf8')) as {
      dependencies: Record<string, string>
    }
    for (const dependency of ['busboy', 'ws'])
      expect(pkg.dependencies).not.toHaveProperty(dependency)
  })
})
