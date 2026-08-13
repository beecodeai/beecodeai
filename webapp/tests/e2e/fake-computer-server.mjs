import http from 'node:http'
import { WebSocketServer } from 'ws'

const port = Number(process.env.FAKE_SERVER_PORT || 19630)
const host = process.env.FAKE_SERVER_HOST || '127.0.0.1'
const acceptance = process.env.FAKE_SERVER_ACCEPTANCE === '1'
let offline = false
let ownership = false
let computer = null
let computers = acceptance
  ? [
      {
        id: 'computer-qa',
        display_name: 'BPR 5 验收电脑',
        deleted_at: null,
        created_at: 1,
        updated_at: 1,
      },
    ]
  : []
let agents = acceptance
  ? [
      {
        id: 'agent-qa',
        computer_id: 'computer-qa',
        display_name: 'BPR 5 Agent',
        description: '中心 Agent 验收数据',
        runtime_type: 'claude',
        provider_id: null,
        builtin_model: null,
        message_delivery_script: null,
        order: 1,
        created_at: 1,
        updated_at: 1,
      },
    ]
  : []
let repos = acceptance
  ? [
      {
        id: 'repo-qa',
        repo_type: 'git',
        computer_id: null,
        git_url: 'https://example.invalid/bpr5.git',
        branch: 'main',
        description: 'BPR 5 acceptance',
        subdirectory: null,
        allow_init_script: false,
        init_source: 'repo_file',
        workdir_cache_source: 'repo_file',
        credential_ids: [],
        created_at: 1,
        updated_at: 1,
      },
    ]
  : []
let taskSession = acceptance
let taskEventVersion = 1
const requests = []
let wsConnections = 0

const resource = {
  isolation: 'cgroup',
  fallback_reason: null,
  guard: {
    psi: { memory: 'ok', io: 'ok' },
    limits: { cpu_cores: 4, memory_high_bytes: 4_294_967_296, memory_max_bytes: 8_589_934_592 },
  },
  disk: {
    status: 'ok',
    path: '/',
    total_bytes: 100_000,
    available_bytes: 60_000,
    used_bytes: 40_000,
    warning_percent: 80,
    block_percent: 95,
    used_percent: 40,
  },
  btrfs: {
    health: { status: 'not_btrfs', path: '/' },
    subvolumes: { status: 'ok', total: 0, task: 0, nested: 0, expired_closed: 0 },
  },
  thermal: { sensors: [] },
  active_session_count: 0,
  sessions: [],
  heavy_workloads: [],
}

const runtimeInfo = {
  runtime_infos: [
    {
      type: 'claude',
      name: 'Claude',
      supportsBuiltinModels: true,
      registered: true,
      version: 'test',
    },
  ],
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (chunk) => {
      data += chunk
    })
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {})
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

function sendAttachment(res) {
  const body = 'central Attachment acceptance content\n'
  res.writeHead(200, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'content-disposition': 'inline; filename=acceptance.txt',
    'access-control-allow-origin': '*',
  })
  res.end(body)
}

function send(res, status, value) {
  res.writeHead(status, {
    'content-type': 'application/json',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type,x-request-id',
  })
  res.end(JSON.stringify(value))
}

const server = http
  .createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': 'content-type,x-request-id',
      })
      return res.end()
    }

    const params = await readBody(req)
    const requestUrl = new URL(req.url, `http://${req.headers.host || `${host}:${port}`}`)
    requests.push({ method: req.method, path: req.url, body: params, headers: req.headers })

    if (req.url === '/__test/reset') {
      offline = false
      ownership = false
      computer = null
      computers = []
      agents = []
      repos = []
      taskSession = false
      taskEventVersion = 1
      requests.length = 0
      wsConnections = 0
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/ownership') {
      ownership = true
      computers = [
        { id: 'computer-a', display_name: 'Alpha', deleted_at: null, created_at: 1, updated_at: 1 },
        {
          id: 'computer-b',
          display_name: 'Beta Offline',
          deleted_at: null,
          created_at: 1,
          updated_at: 1,
        },
        {
          id: 'computer-deleted',
          display_name: 'Retired',
          deleted_at: 2,
          created_at: 1,
          updated_at: 2,
        },
      ]
      agents = []
      repos = []
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/task-session') {
      taskSession = true
      computers = [
        { id: 'computer-a', display_name: 'Alpha', deleted_at: null, created_at: 1, updated_at: 1 },
        { id: 'computer-b', display_name: 'Beta', deleted_at: null, created_at: 1, updated_at: 1 },
      ]
      agents = [
        {
          id: 'agent-a',
          computer_id: 'computer-a',
          display_name: 'Agent A',
          runtime_type: 'claude',
          created_at: 1,
          updated_at: 1,
        },
        {
          id: 'agent-b',
          computer_id: 'computer-b',
          display_name: 'Agent B',
          runtime_type: 'claude',
          created_at: 1,
          updated_at: 1,
        },
      ]
      repos = [
        {
          id: 'repo-git',
          repo_type: 'git',
          computer_id: null,
          git_url: 'git@example/repo.git',
          branch: 'main',
          credential_ids: [],
          created_at: 1,
          updated_at: 1,
        },
        {
          id: 'repo-local',
          repo_type: 'local_path',
          computer_id: 'computer-a',
          local_path: '/srv/repo',
          credential_ids: [],
          created_at: 1,
          updated_at: 1,
        },
      ]
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/advance-task') {
      taskEventVersion = 2
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/offline') {
      offline = true
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/reset-requests') {
      requests.length = 0
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/requests') return send(res, 200, requests)
    if (req.url === '/__test/ws') return send(res, 200, { connections: wsConnections })
    if (acceptance && req.method === 'GET' && requestUrl.pathname === '/api/attachment/download') {
      return requestUrl.searchParams.get('id') === 'attachment-qa'
        ? sendAttachment(res)
        : send(res, 404, { code: 'ObjectNotFound', message: 'Attachment not found' })
    }
    if (req.method !== 'POST') {
      return send(res, 405, { code: 'MethodNotAllowed', message: 'POST only' })
    }
    if (req.url === '/api/server/health') {
      return send(res, 200, { service: 'beecodeai-server', version: 'test', ready: true })
    }
    if (acceptance && req.url === '/api/collection/list')
      return send(res, 200, [
        {
          id: 101,
          name: 'BPR 5 验收清单',
          repo_ids: ['repo-qa'],
          order: 1,
          created_at: 1,
          updated_at: 1,
        },
      ])
    if (acceptance && req.url === '/api/memory/list')
      return send(res, 200, {
        effective_context: { capacity_chars: 20000, used_chars: 18 },
        memories: [
          {
            id: 1,
            agent_id: 'agent-qa',
            content: '中心 Memory 验收数据',
            maintained_by: 'human',
            created_task_id: 'task-qa',
            last_used_task_id: 'task-qa',
            last_activated_at: 1,
            created_at: 1,
            updated_at: 1,
            deleted_at: null,
            status: 'active',
            rank: 1,
            content_chars: 18,
          },
        ],
      })
    if (acceptance && req.url === '/api/usage/generate') {
      if (params.computer_id !== 'computer-qa') {
        return send(res, 400, { code: 'InvalidComputer', message: 'Expected computer-qa' })
      }
      return send(res, 200, {
        generated_at: Date.now(),
        duration_ms: 10,
        since: '2026-08-07',
        until: '2026-08-13',
        timezone: 'Asia/Shanghai',
        ccusage_version: 'acceptance',
        sources: [],
        task_usage: [
          {
            task_id: 'task-qa',
            task_title: 'BPR 5 APK 验收',
            agent_id: 'agent-qa',
            agent_display_name: 'BPR 5 Agent',
            runtime_type: 'claude',
            session_count: 1,
            input_tokens: 100,
            output_tokens: 20,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            total_tokens: 120,
            cache_hit_rate: 0,
          },
        ],
        attribution: {
          matched_sessions: 1,
          total_sessions: 1,
          matched_tokens: 120,
          total_session_tokens: 120,
          session_token_coverage: 1,
        },
      })
    }
    if (req.url === '/api/computer/list')
      return send(res, 200, computers.length ? computers : computer ? [computer] : [])
    if (req.url === '/api/computer/create') {
      computer = {
        id: 'computer-1',
        display_name: params.display_name,
        deleted_at: null,
        created_at: 1,
        updated_at: 1,
      }
      return send(res, 200, {
        computer_id: 'computer-1',
        install_command: 'install beecodeai --computer computer-1',
      })
    }
    if (req.url === '/api/computer/get') {
      return computer
        ? send(res, 200, computer)
        : send(res, 404, { code: 'ComputerNotFound', message: 'not found' })
    }
    if (req.url === '/api/computer/rename') {
      computer = { ...computer, display_name: params.display_name, updated_at: 2 }
      return send(res, 200, computer)
    }
    if (req.url === '/api/computer/delete') {
      computer = { ...computer, deleted_at: Date.now() }
      return send(res, 200, { deleted: true })
    }

    if (acceptance && req.url === '/api/task/list') {
      return send(res, 200, [
        {
          id: 'task-qa',
          num: 462,
          repo_id: 'repo-qa',
          title: 'BPR 5 APK 验收',
          description: '[acceptance.txt](attachment://attachment-qa)',
          status: 'open',
          agent_ids: ['agent-qa'],
          paused_agent_ids: [],
          executor_agent_id: 'agent-qa',
          reviewer_agent_id: null,
          workflow_stage: 'developing',
          privileged_mode: false,
          last_event_id: 1,
          created_at: 1,
          updated_at: 1,
          closed_at: null,
        },
      ])
    }
    if (taskSession && req.url === '/api/task/list') {
      return send(
        res,
        200,
        ['task-git', 'task-local'].map((id, index) => ({
          id,
          num: index + 1,
          repo_id: id === 'task-git' ? 'repo-git' : 'repo-local',
          title: id === 'task-git' ? 'Git Task' : 'Local Task',
          status: 'open',
          agent_ids: ['agent-a'],
          paused_agent_ids: [],
          executor_agent_id: 'agent-a',
          reviewer_agent_id: null,
          workflow_stage: 'developing',
          privileged_mode: false,
          last_event_id: taskEventVersion,
          created_at: 1,
          updated_at: taskEventVersion,
          closed_at: null,
        })),
      )
    }
    if (acceptance && req.url === '/api/task/get' && params.id === 'task-qa') {
      return send(res, 200, {
        id: 'task-qa',
        num: 462,
        repo_id: 'repo-qa',
        title: 'BPR 5 APK 验收',
        description: '[acceptance.txt](attachment://attachment-qa)',
        status: 'open',
        agent_ids: ['agent-qa'],
        paused_agent_ids: [],
        executor_agent_id: 'agent-qa',
        reviewer_agent_id: null,
        workflow_stage: 'developing',
        privileged_mode: false,
        last_event_id: 1,
        created_at: 1,
        updated_at: 1,
        closed_at: null,
      })
    }
    if (taskSession && req.url === '/api/task/get') {
      const local = params.id === 'task-local'
      return send(res, 200, {
        id: params.id,
        num: local ? 2 : 1,
        repo_id: local ? 'repo-local' : 'repo-git',
        title: local ? 'Local Task' : 'Git Task',
        status: 'open',
        agent_ids: ['agent-a'],
        paused_agent_ids: [],
        executor_agent_id: 'agent-a',
        reviewer_agent_id: null,
        workflow_stage: 'developing',
        privileged_mode: false,
        last_event_id: taskEventVersion,
        created_at: 1,
        updated_at: taskEventVersion,
        closed_at: null,
      })
    }
    if (taskSession && req.url === '/api/task/getEvents') {
      const events = [
        {
          id: 1,
          task_id: params.task_id,
          type: 'comment',
          author_id: 'boss',
          author_type: 'human',
          created_at: 1,
          content: 'central event one',
        },
        ...(taskEventVersion > 1
          ? [
              {
                id: 2,
                task_id: params.task_id,
                type: 'comment',
                author_id: 'boss',
                author_type: 'human',
                created_at: 2,
                content: 'central event two',
              },
            ]
          : []),
      ]
      return send(
        res,
        200,
        events.filter((event) => event.id > (params.after_event_id ?? 0)),
      )
    }
    if (taskSession && req.url === '/api/task/updateAgents')
      return send(res, 200, {
        id: params.id,
        num: 1,
        repo_id: 'repo-git',
        title: 'Git Task',
        status: 'open',
        agent_ids: ['agent-a', 'agent-b'],
        paused_agent_ids: [],
        executor_agent_id: 'agent-a',
        reviewer_agent_id: null,
        workflow_stage: 'developing',
        privileged_mode: false,
        last_event_id: taskEventVersion,
        created_at: 1,
        updated_at: 2,
        closed_at: null,
      })
    if (acceptance && req.url === '/api/session/list') return send(res, 200, [])
    if (taskSession && req.url === '/api/session/list')
      return send(res, 200, [
        {
          id: 'session-1',
          task_id: 'task-git',
          agent_id: 'agent-a',
          computer_id: 'computer-b',
          desired_state: 'active',
          desired_reason: 'task_lifecycle',
          last_status: 'failed',
          last_status_at: 1000,
          created_at: 1,
          updated_at: 2,
          desired_ended_at: null,
        },
      ])
    if (taskSession && req.url === '/api/session/get')
      return send(res, 200, {
        id: 'session-1',
        task_id: 'task-git',
        agent_id: 'agent-a',
        computer_id: 'computer-b',
        desired_state: 'active',
        desired_reason: 'task_lifecycle',
        last_status: 'failed',
        last_status_at: 1000,
        created_at: 1,
        updated_at: 2,
        desired_ended_at: null,
      })
    if (taskSession && req.url === '/api/session/close')
      return send(res, 503, { code: 'OutcomeUnknown', message: 'unknown' })
    if (
      taskSession &&
      (req.url === '/api/session/gitStatus' || req.url === '/api/session/getContextUsage')
    )
      return send(
        res,
        200,
        req.url.endsWith('gitStatus')
          ? { status: 'not_git' }
          : { status: 'unavailable', runtime: 'claude', reason: 'not_running' },
      )
    if (req.url === '/api/provider/list') return send(res, 200, [])
    if (req.url === '/api/credential/list') return send(res, 200, [])
    if (req.url === '/api/agent/list') return send(res, 200, agents)
    if (req.url === '/api/agent/create') {
      const created = {
        id: params.id,
        computer_id: params.computer_id,
        display_name: params.id,
        provider_id: params.provider_id ?? null,
        builtin_model: params.builtin_model ?? null,
        description: params.description ?? '',
        runtime_type: params.runtime_type ?? 'claude',
        message_delivery_script: params.message_delivery_script ?? null,
        order: params.order ?? null,
        created_at: 3,
        updated_at: 3,
      }
      agents.push(created)
      return send(res, 200, created)
    }
    if (req.url === '/api/agent/copy') {
      const source = agents.find((agent) => agent.id === params.source_agent_id)
      const created = {
        ...source,
        id: params.id,
        display_name: params.id,
        computer_id: params.computer_id,
        created_at: 4,
        updated_at: 4,
      }
      agents.push(created)
      return send(res, 200, created)
    }
    if (req.url === '/api/repo/list') return send(res, 200, repos)
    if (req.url === '/api/repo/create') {
      const created = {
        id: params.id,
        repo_type: params.repo_type,
        computer_id: params.computer_id ?? null,
        git_url: params.git_url ?? null,
        branch: params.branch ?? 'main',
        description: params.description ?? null,
        subdirectory: params.subdirectory ?? null,
        local_path: params.local_path ?? null,
        allow_init_script: params.allow_init_script ?? false,
        init_sh: params.init_sh ?? null,
        workdir_cache_json: params.workdir_cache_json ?? null,
        credential_ids: params.credential_ids ?? [],
        created_at: 3,
        updated_at: 3,
      }
      repos.push(created)
      return send(res, 200, created)
    }
    if (req.url === '/api/computer/status') {
      if (taskSession && params.computer_id === 'computer-b')
        return send(res, 503, { code: 'ComputerOffline', message: 'offline' })
      return offline
        ? send(res, 503, { code: 'ComputerOffline', message: 'offline' })
        : send(res, 200, { online: true })
    }
    if (req.url === '/api/computer/resource') {
      return offline
        ? send(res, 503, { code: 'ComputerOffline', message: 'offline' })
        : send(res, 200, resource)
    }
    if (req.url === '/api/computer/runtime_info') {
      if (offline || (ownership && params.computer_id === 'computer-b')) {
        return send(res, 503, { code: 'ComputerOffline', message: 'offline' })
      }
      if (ownership && params.computer_id === 'computer-a') {
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
      return send(res, 200, runtimeInfo)
    }
    if (req.url === '/api/runtime/listModels') {
      if (offline || (ownership && params.computer_id === 'computer-b')) {
        return send(res, 503, { code: 'ComputerOffline', message: 'offline' })
      }
      return send(res, 200, {
        supported: true,
        loggedIn: true,
        account: { email: 'test@example.com' },
        models: [
          { value: '', displayName: 'Claude Default', description: 'Runtime default model' },
        ],
        emptyMessage: '',
      })
    }
    return send(res, 500, {
      code: 'UnexpectedRoute',
      message: `Unexpected ${req.method} ${req.url}`,
      data: { requests },
    })
  })
  .listen(port, host, () => console.log(`fake computer server ${host}:${port}`))

const wsServer = new WebSocketServer({ server, path: '/api/ws/stream' })
wsServer.on('connection', () => {
  wsConnections += 1
})
