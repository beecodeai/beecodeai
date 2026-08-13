import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { Methods } from '../src/protocol'
import { createRouter } from '../src/router-setup'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = join(HERE, '../src')

const FINAL_ROUTE_MANIFEST = `
daemon/computer/health
daemon/heavy/list
daemon/heavy/start
daemon/heavy/stop
daemon/pull-request/merge
daemon/pull-request/view
daemon/runtime/agent-self-test
daemon/runtime/models
daemon/runtime/provider-self-test
daemon/runtime/resource
daemon/runtime/runtime-info
daemon/runtime/usage
daemon/session/abandon
daemon/session/cleanup
daemon/session/close
daemon/session/context-usage
daemon/session/ensure
daemon/session/events-available
daemon/session/git-status
daemon/session/interrupt
daemon/session/messages
daemon/session/messages-stream
daemon/session/status
daemon/session/stop
runtimeWorker/attach
runtimeWorker/bootstrap
runtimeWorker/messageCommitted
runtimeWorker/startupResult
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
  it('exposes exactly the final daemon execution route allowlist', () => {
    const methods = Object.values(Methods)
      .flatMap((module) => Object.values(module))
      .sort()
    expect(methods).toEqual(FINAL_ROUTE_MANIFEST)

    const router = createRouter()
    expect(router.list()).toEqual(FINAL_ROUTE_MANIFEST)
  })

  it('does not import center business handlers from the production router', () => {
    const source = readFileSync(join(SRC, 'router-setup.ts'), 'utf8')
    for (const forbidden of FORBIDDEN_PRODUCTION_IMPORTS) expect(source).not.toContain(forbidden)
  })

  it('keeps pull request operations as daemon execution routes only', () => {
    expect(Methods.pullRequest.view).toBe('daemon/pull-request/view')
    expect(Methods.pullRequest.merge).toBe('daemon/pull-request/merge')
    expect(createRouter().list()).not.toContain('pull-request/view')
    expect(createRouter().list()).not.toContain('pull-request/merge')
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
  'services/auto-follow-up-scheduler.ts',
  'services/recurring-scheduler.ts',
  'services/task-session-coordinator.ts',
]

describe('removed center production files', () => {
  it('does not retain replaced center owners as importable production modules', async () => {
    const { existsSync } = await import('node:fs')
    for (const path of FORBIDDEN_CENTER_FILES) expect(existsSync(join(SRC, path)), path).toBe(false)
  })
})
