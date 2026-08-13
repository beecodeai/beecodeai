import { describe, expect, it } from 'vitest'
import { Methods } from '../src/protocol'
import { createRouter } from '../src/router-setup'

const ROUTE_MANIFEST = `
agent/create
agent/delete
agent/get
agent/list
agent/selfTest
agent/testMessageDelivery
agent/update
collection/create
collection/delete
collection/get
collection/list
collection/update
comment/create
comment/list
credential/create
credential/delete
credential/get
credential/list
credential/update
daemon/computer/health
daemon/heavy/list
daemon/heavy/start
daemon/heavy/stop
daemon/info
daemon/ping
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
memory/add
memory/edit
memory/forget
memory/list
memory/purge
memory/reinforce
memory/restore
model-provider/create
model-provider/delete
model-provider/get
model-provider/list
model-provider/selfTest
model-provider/update
pull-request/merge
pull-request/view
repo/create
repo/delete
repo/get
repo/list
repo/update
runtimeWorker/attach
runtimeWorker/bootstrap
runtimeWorker/messageCommitted
runtimeWorker/startupResult
session/abandon
session/close
session/get
session/getContextUsage
session/getMessages
session/gitStatus
session/interrupt
session/list
task/close
task/copy
task/create
task/get
task/getEvents
task/link
task/list
task/reopen
task/trigger
task/update
task/updateAgents
task/updateAutoFollowUp
`
  .trim()
  .split('\n')

describe('daemon route manifest', () => {
  it('keeps the approved RPC surface unchanged', () => {
    const methods = Object.values(Methods)
      .flatMap((module) => Object.values(module))
      .sort()
    expect(methods).toEqual(ROUTE_MANIFEST)
    const router = createRouter({ sessionManager: {} as never })
    for (const method of ROUTE_MANIFEST) {
      if (method === Methods.session.messagesStream) continue
      expect(router.has(method)).toBe(true)
    }
  })
})
