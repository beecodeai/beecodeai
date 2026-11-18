/**
 * BeeCodeAI-owned DSH application surface (S).
 *
 * The source is materialized as `beecodeai-dsh.mjs` into the private launch
 * directory and loaded through the official `--patch` overlay. It owns the
 * single stdio channel; the daemon talks JSON-RPC 2.0 / NDJSON to it.
 *
 * Kept as an embedded source string (not a copied file) so the production
 * daemon bundle stays self-contained, matching the literal system prompt plugin.
 */
export const DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE = `
// BeeCodeAI-owned DeepSeek Harness application surface (S).
//
// Materialized by the daemon into the private launch directory and loaded by
// DSH through the official --patch overlay. It owns the single stdio channel
// and speaks JSON-RPC 2.0 / NDJSON with the daemon.
//
// It only uses public DSH plugin API (ctx.agents.*, ctx.on(...), ctx.sessions.*)
// plus node: builtins. It never imports or copies official DSH source.
export const name = 'beecodeai-dsh'
export const inject = ['agents', 'sessions', 'agentDefaultModel']

const NL = String.fromCharCode(10)

const RPC = {
  CAPABILITY_MISSING: -32010,
  RESUME_NOT_FOUND: -32011,
  RESUME_CORRUPT: -32012,
  RESUME_INCOMPATIBLE: -32013,
  NOT_INITIALIZED: -32014,
  UNKNOWN_SESSION: -32015,
  UNKNOWN_METHOD: -32601,
  INTERNAL: -32000,
}

function rpcError(code, message) {
  const error = new Error(message)
  error.rpcCode = code
  return error
}

function isNotFound(error) {
  if (error && error.name === 'SessionPersistenceNotFoundError') return true
  return /not found|no such|unknown session/i.test(String((error && error.message) || error))
}

function isCorrupt(error) {
  if (error && error.name === 'SessionPersistenceCorruptionError') return true
  return /corrupt|invalid log/i.test(String((error && error.message) || error))
}

function isIncompatible(error) {
  if (error && error.name === 'SessionFormatUnsupportedError') return true
  return /incompatible|unsupported version|unsupported format/i.test(String((error && error.message) || error))
}

export function apply(ctx, config) {
  const cfg = config || {}
  let provider = cfg.provider
  let model = cfg.model
  let cwd = cfg.cwd
  const handles = new Map()
  const currentTurn = new Map()
  const pendingByMessage = new Map()
  // 子会话 id → 父会话 id（由 session/created 建立），用于 subagent/start|end 归属。
  const childParents = new Map()
  // 每个父会话当前活跃的子代理 id 集合；只在 0 → >0 / >0 → 0 跃迁时通知 daemon。
  const activeChildren = new Map()
  let initialized = false
  let shuttingDown = false
  let teardownTask

  const missing = []
  if (!cwd) missing.push('config.cwd')
  if (!ctx.agents || typeof ctx.agents.create !== 'function') missing.push('ctx.agents.create')
  if (!ctx.agents || typeof ctx.agents.resume !== 'function') missing.push('ctx.agents.resume')
  if (typeof ctx.on !== 'function') missing.push('ctx.on')
  if (missing.length > 0) {
    throw new Error('beecodeai-dsh capability self-check failed: missing ' + missing.join(', '))
  }

  const capabilities = {
    resume: true,
    cancel: true,
    steer: true,
    followup: true,
    events: true,
    durableUserMessage: true,
  }

  const send = (obj) => {
    process.stdout.write(JSON.stringify(obj) + NL)
  }
  const notify = (method, params) => {
    send({ jsonrpc: '2.0', method: method, params: params })
  }
  const reply = (id, result) => {
    send({ jsonrpc: '2.0', id: id, result: result })
  }
  const replyError = (id, code, message) => {
    send({ jsonrpc: '2.0', id: id, error: { code: code, message: message } })
  }

  const agentOptions = () => {
    const options = {}
    if (provider !== undefined && provider !== null && provider !== '') options.provider = provider
    if (model !== undefined && model !== null && model !== '') options.model = model
    return options
  }

  const routedAgents = new WeakSet()

  const hasExplicitRoute = () => {
    const hasProvider = provider !== undefined && provider !== null && provider !== ''
    const hasModel = model !== undefined && model !== null && model !== ''
    return hasProvider && hasModel
  }

  // 产品配置的 Provider/Model 是会话路线的唯一真源：显式路由取 Agent 配置，内置模式取
  // DSH 自己的默认模型。DSH 会优先用会话记录里的上一次模型（agentOptions 只是没有记录时
  // 的兜底），换模型后必须先用 model.select() 在 step 准备前把会话切过来，否则请求仍带
  // 旧模型名，pi-ai 找不到就整轮失败；在 agent/request 事后改路线会被 DSH 拒绝。
  const desiredModelSelection = () => {
    if (hasExplicitRoute()) return { provider: provider, model: model }
    const service = ctx.agentDefaultModel
    let selection
    try {
      selection =
        service && typeof service.currentSelection === 'function'
          ? service.currentSelection()
          : undefined
    } catch (_selectionError) {
      selection = undefined
    }
    if (!selection || !selection.provider || !selection.model) return undefined
    return selection
  }

  // Builtin mode: the daemon creates agents without an explicit provider/model,
  // but DSH's ACP surface does not apply the profile's agent-default-model on
  // its own. Bridge that default into prompt assembly and the model request so
  // a user who only configured DSH's own credentials still gets a usable agent.
  const installModelRoute = (handle) => {
    const agent = handle && handle.agent
    if (!agent || !agent.ctx) return
    const desired = desiredModelSelection()
    if (desired) {
      const modelApi = agent.model
      if (
        modelApi &&
        typeof modelApi.current === 'function' &&
        typeof modelApi.select === 'function'
      ) {
        const current = modelApi.current()
        if (
          !current ||
          current.provider !== desired.provider ||
          current.model !== desired.model
        ) {
          modelApi.select(desired)
        }
      }
    }
    if (hasExplicitRoute()) return
    if (!desired) return
    if (routedAgents.has(agent)) return
    routedAgents.add(agent)
    const selection = desired
    agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
      const assembled = await next()
      return {
        ...assembled,
        variables: {
          ...assembled.variables,
          provider: selection.provider,
          model: selection.model,
        },
      }
    })
    agent.ctx.on('agent/request', async (_payload, next) => {
      const resolved = await next()
      const rest = { ...resolved }
      delete rest.reasoningEffort
      return {
        ...rest,
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: selection.reasoningEffort }),
      }
    })
  }

  const assertAgent = (handle) => {
    const agent = handle && handle.agent
    if (
      !agent ||
      typeof agent.followup !== 'function' ||
      typeof agent.steer !== 'function' ||
      typeof agent.cancel !== 'function'
    ) {
      throw rpcError(
        RPC.CAPABILITY_MISSING,
        'beecodeai-dsh capability self-check failed: agent.followup/steer/cancel unavailable',
      )
    }
    installModelRoute(handle)
    return handle
  }

  const createUserMessage = (text) => {
    return {
      id: 'dsh-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12),
      role: 'user',
      content: [{ type: 'text', text: text }],
      source: { kind: 'user' },
    }
  }

  // 把「这条投递已经持久化进队列」通知出去（input.consumed）。
  // 受理事实有两条来源：agent/inbox/spliced（消息落进 inbox 即已持久化，最权威）
  // 与更晚的 user/message（兜底，daemon 侧按 inputId 去重）。
  // 回包慢时 daemon 靠这条事实判受理，不会把已受理的投递判成失败。
  const consumePending = (sessionId, messageId) => {
    const pending = pendingByMessage.get(messageId)
    if (pending === undefined) return
    pendingByMessage.delete(messageId)
    notify('input.consumed', {
      sessionId: sessionId,
      inputId: pending.inputId,
      messageId: messageId,
      turn: currentTurn.has(sessionId) ? currentTurn.get(sessionId) : null,
    })
  }

  const resumeOrCreate = async (sessionId) => {
    const live = handles.get(sessionId)
    if (live !== undefined) return live
    try {
      const handle = assertAgent(
        await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: agentOptions() }),
      )
      handles.set(sessionId, handle)
      return handle
    } catch (error) {
      if (!isNotFound(error)) throw error
      const handle = assertAgent(
        await ctx.agents.create({ sessionId: sessionId, meta: { cwd: cwd }, agentOptions: agentOptions() }),
      )
      handles.set(sessionId, handle)
      return handle
    }
  }

  const handlers = {
    initialize: (params) => {
      if (params.provider !== undefined && params.provider !== null && params.provider !== '') {
        provider = params.provider
      }
      if (params.model !== undefined && params.model !== null && params.model !== '') {
        model = params.model
      }
      if (params.cwd !== undefined && params.cwd !== null && params.cwd !== '') {
        cwd = params.cwd
      }
      initialized = true
      return { serverInfo: { name: 'beecodeai-dsh', version: '1.0.0' }, capabilities: capabilities }
    },
    'session/create': async (params) => {
      const sessionId = String(params.sessionId)
      const live = handles.get(sessionId)
      if (live !== undefined) {
        return { sessionId: sessionId, created: false, agentId: String(live.agent.id) }
      }
      const handle = assertAgent(
        await ctx.agents.create({ sessionId: sessionId, meta: { cwd: cwd }, agentOptions: agentOptions() }),
      )
      handles.set(sessionId, handle)
      return { sessionId: sessionId, created: true, agentId: String(handle.agent.id) }
    },
    'session/resume': async (params) => {
      const sessionId = String(params.sessionId)
      const live = handles.get(sessionId)
      if (live !== undefined) {
        return { sessionId: sessionId, resumed: true, alreadyLive: true, agentId: String(live.agent.id) }
      }
      let handle
      try {
        handle = assertAgent(
          await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: agentOptions() }),
        )
      } catch (error) {
        if (isNotFound(error)) throw rpcError(RPC.RESUME_NOT_FOUND, 'session not found: ' + sessionId)
        if (isCorrupt(error)) throw rpcError(RPC.RESUME_CORRUPT, 'session is corrupt: ' + sessionId)
        if (isIncompatible(error)) {
          throw rpcError(RPC.RESUME_INCOMPATIBLE, 'session is incompatible: ' + sessionId)
        }
        throw error
      }
      handles.set(sessionId, handle)
      return { sessionId: sessionId, resumed: true, alreadyLive: false, agentId: String(handle.agent.id) }
    },
    'session/prompt': async (params) => {
      if (!initialized) throw rpcError(RPC.NOT_INITIALIZED, 'beecodeai-dsh is not initialized')
      const sessionId = String(params.sessionId)
      const inputId = String(params.inputId)
      const text = String(params.text)
      const requested = params.delivery === 'steer' ? 'steer' : 'queue'
      const handle = await resumeOrCreate(sessionId)
      const message = createUserMessage(text)
      pendingByMessage.set(message.id, { sessionId: sessionId, inputId: inputId })
      let delivery = requested
      try {
        if (requested === 'steer') handle.agent.steer(message)
        else handle.agent.followup(message)
      } catch (error) {
        if (requested !== 'steer') {
          pendingByMessage.delete(message.id)
          throw error
        }
        // Race: the turn ended between the daemon decision and injection.
        // Fall back to queue so the input is never lost.
        try {
          handle.agent.followup(message)
          delivery = 'queue'
        } catch (fallbackError) {
          pendingByMessage.delete(message.id)
          throw fallbackError
        }
      }
      return { sessionId: sessionId, messageId: message.id, delivery: delivery }
    },
    'session/cancel': async (params) => {
      const sessionId = String(params.sessionId)
      const handle = handles.get(sessionId)
      if (handle === undefined) throw rpcError(RPC.UNKNOWN_SESSION, 'unknown session: ' + sessionId)
      handle.agent.cancel({ kind: 'user' })
      // 父 turn 已结束时 agent.cancel 触及不到后台子代理；按活跃集合逐个停。
      const children = activeChildren.get(sessionId)
      if (children !== undefined && typeof ctx.get === 'function') {
        let subagents
        try {
          subagents = ctx.get('subagents')
        } catch (_subagentsError) {
          subagents = undefined
        }
        if (subagents && typeof subagents.interrupt === 'function') {
          for (const childId of Array.from(children)) {
            try {
              subagents.interrupt(childId, { kind: 'user', parentSessionId: sessionId })
            } catch (_interruptError) {
              // 单个子代理取消失败不阻塞其余子代理。
            }
          }
        }
      }
      // 后台命令：agent.cancel 触及不到 job，按本会话活跃 job 逐个 kill。
      if (typeof ctx.get === 'function') {
        let jobs
        try {
          jobs = ctx.get('jobs')
        } catch (_jobsError) {
          jobs = undefined
        }
        if (jobs && typeof jobs.list === 'function' && typeof jobs.kill === 'function') {
          let owned
          try {
            owned = jobs.list(sessionId)
          } catch (_listError) {
            owned = []
          }
          for (const job of owned) {
            if (!job || (job.status !== 'running' && job.status !== 'stopping')) continue
            try {
              jobs.kill(job.id, sessionId, 'user')
            } catch (_killError) {
              // 单个 job 取消失败不阻塞其余 job。
            }
          }
        }
      }
      return { sessionId: sessionId, cancelled: true }
    },
    shutdown: async () => {
      await teardown()
      return {}
    },
  }

  const teardown = () => {
    if (teardownTask !== undefined) return teardownTask
    shuttingDown = true
    teardownTask = (async () => {
      const records = Array.from(handles.values())
      handles.clear()
      pendingByMessage.clear()
      childParents.clear()
      activeChildren.clear()
      for (const handle of records) {
        try {
          if (ctx.sessions && typeof ctx.sessions.flush === 'function') {
            await ctx.sessions.flush(handle.agent.session)
          }
        } catch (_flushError) {
          // Persistence flush is best effort on shutdown; dispose still runs.
        }
      }
      await Promise.allSettled(records.map((handle) => Promise.resolve().then(() => handle.dispose())))
    })()
    return teardownTask
  }

  const disposeAndExit = (code) => {
    setTimeout(() => {
      Promise.resolve()
        .then(() => teardown())
        .catch(() => undefined)
        .then(() => Promise.allSettled([Promise.resolve().then(() => ctx.root.fiber.dispose())]))
        .catch(() => undefined)
        .then(() => process.exit(code))
    }, 10)
  }

  const finish = () => {
    if (shuttingDown) return
    shuttingDown = true
    disposeAndExit(0)
  }

  const handleLine = async (line) => {
    let frame
    try {
      frame = JSON.parse(line)
    } catch (_parseError) {
      return
    }
    if (!frame || frame.method === undefined || frame.id === undefined) return
    const handler = handlers[frame.method]
    if (handler === undefined) {
      replyError(frame.id, RPC.UNKNOWN_METHOD, 'unknown method: ' + frame.method)
      return
    }
    try {
      const result = await handler(frame.params || {})
      reply(frame.id, result)
      if (frame.method === 'shutdown') disposeAndExit(0)
    } catch (error) {
      const code = error && typeof error.rpcCode === 'number' ? error.rpcCode : RPC.INTERNAL
      replyError(frame.id, code, String((error && error.message) || error))
    }
  }

  ctx.effect(() => {
    const disposers = [
      // 后台子代理的开始/结束：只把「父会话有没有活跃子代理」这一布尔转给 daemon，
      // 不转发子代理事件或内容。
      ctx.on('subagent/start', (info) => {
        if (!info || info.id === undefined) return
        const childId = String(info.id)
        const parent = childParents.get(childId)
        if (parent === undefined || !handles.has(parent)) return
        let set = activeChildren.get(parent)
        if (set === undefined) {
          set = new Set()
          activeChildren.set(parent, set)
        }
        if (set.has(childId)) return
        const wasEmpty = set.size === 0
        set.add(childId)
        if (wasEmpty) {
          notify('subagent.activity', { sessionId: parent, childId: childId, active: true })
        }
      }),
      ctx.on('subagent/end', (info) => {
        if (!info || info.id === undefined) return
        const childId = String(info.id)
        const parent = childParents.get(childId)
        if (parent === undefined) return
        const set = activeChildren.get(parent)
        if (set === undefined) return
        if (!set.delete(childId)) return
        if (set.size === 0) {
          activeChildren.delete(parent)
          notify('subagent.activity', { sessionId: parent, childId: childId, active: false })
        }
      }),
      ctx.on('session/event', (session, event) => {
        if (!session || !event) return
        const sessionId = String(session.id)
        if (!handles.has(sessionId)) return
        notify('session.event', { sessionId: sessionId, event: event })
        const data = event.data || {}
        if (event.type === 'turn/start' && typeof data.turn === 'number') {
          currentTurn.set(sessionId, data.turn)
        }
        if (event.type === 'turn/end') {
          currentTurn.delete(sessionId)
        }
        if (event.type === 'user/message' && typeof data.id === 'string') {
          consumePending(sessionId, data.id)
        }
        // 受理事实：消息进入 inbox 即已持久化（见 daemon/docs/session-lifecycle-facts.md）。
        if (event.type === 'agent/inbox/spliced' && Array.isArray(data.inserted)) {
          for (const inserted of data.inserted) {
            if (inserted && typeof inserted.id === 'string') consumePending(sessionId, inserted.id)
          }
        }
      }),
      ctx.on('agent/status', (payload) => {
        if (!payload || !payload.agent || !payload.agent.session) return
        const sessionId = String(payload.agent.session.id)
        if (!handles.has(sessionId)) return
        notify('session.status', { sessionId: sessionId, status: payload.status })
      }),
      ctx.on('session/created', (session) => {
        if (!session) return
        const sessionId = String(session.id)
        const parent =
          session.header &&
          session.header.parentSession !== undefined &&
          session.header.parentSession !== null
            ? String(session.header.parentSession)
            : null
        if (parent !== null) childParents.set(sessionId, parent)
        if (handles.has(sessionId)) {
          notify('session.created', { sessionId: sessionId, parentSessionId: parent })
          return
        }
        if (parent !== null && handles.has(parent)) {
          notify('session.created', { sessionId: sessionId, parentSessionId: parent })
        }
      }),
    ]
    return () => {
      for (const dispose of disposers) {
        if (typeof dispose === 'function') dispose()
      }
    }
  }, 'beecodeai-dsh.subscriptions')

  let buffer = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf(NL)) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line.length > 0) void handleLine(line)
    }
  })
  process.stdin.on('end', finish)
  process.stdin.on('close', finish)
  process.stdin.resume()

  process.on('SIGTERM', finish)
  process.on('SIGINT', finish)
}
`
