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
        displayName: 'BPR 5 验收电脑',
        deletedAt: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ]
  : []
let agents = acceptance
  ? [
      {
        id: 'agent-qa',
        computerId: 'computer-qa',
        displayName: 'BPR 5 Agent',
        description: '中心 Agent 验收数据',
        runtimeType: 'claude',
        providerId: null,
        builtinModel: null,
        order: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ]
  : []
let repos = acceptance
  ? [
      {
        id: 'repo-qa',
        repoType: 'git',
        computerId: null,
        gitUrl: 'https://example.invalid/bpr5.git',
        branch: 'main',
        description: 'BPR 5 acceptance',
        subdirectory: null,
        allowInitScript: false,
        initSource: 'repo_file',
        workdirCacheSource: 'repo_file',
        credentialIds: [],
        createdAt: 1,
        updatedAt: 1,
      },
    ]
  : []
let taskSession = acceptance
let taskEventVersion = 1
const requests = []
let wsConnections = 0

const resource = {
  isolation: 'cgroup',
  fallbackReason: null,
  guard: {
    psi: { memory: 'ok', io: 'ok' },
    limits: { cpuCores: 4, memoryHighBytes: 4_294_967_296, memoryMaxBytes: 8_589_934_592 },
  },
  disk: {
    status: 'ok',
    path: '/',
    totalBytes: 100_000,
    availableBytes: 60_000,
    usedBytes: 40_000,
    warningPercent: 80,
    blockPercent: 95,
    usedPercent: 40,
  },
  btrfs: {
    health: { status: 'not_btrfs', path: '/' },
    subvolumes: { status: 'ok', total: 0, task: 0, nested: 0, expiredClosed: 0 },
  },
  thermal: { sensors: [] },
  activeSessionCount: 0,
  sessions: [],
  heavyWorkloads: [],
}

const runtimeInfo = {
  items: [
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
    'content-type': 'application/octet-stream',
    'content-length': Buffer.byteLength(body),
    'content-disposition': 'attachment; filename=acceptance.txt',
    'x-attachment-filename': 'acceptance.txt',
    'x-attachment-media-type': 'text/plain',
    'access-control-allow-origin': '*',
    'access-control-expose-headers': 'Content-Length,X-Attachment-Filename,X-Attachment-Media-Type',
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
        { id: 'computer-a', displayName: 'Alpha', deletedAt: null, createdAt: 1, updatedAt: 1 },
        {
          id: 'computer-b',
          displayName: 'Beta Offline',
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'computer-deleted',
          displayName: 'Retired',
          deletedAt: 2,
          createdAt: 1,
          updatedAt: 2,
        },
      ]
      agents = []
      repos = []
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/task-session') {
      taskSession = true
      computers = [
        { id: 'computer-a', displayName: 'Alpha', deletedAt: null, createdAt: 1, updatedAt: 1 },
        { id: 'computer-b', displayName: 'Beta', deletedAt: null, createdAt: 1, updatedAt: 1 },
      ]
      agents = [
        {
          id: 'agent-a',
          computerId: 'computer-a',
          displayName: 'Agent A',
          runtimeType: 'claude',
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'agent-b',
          computerId: 'computer-b',
          displayName: 'Agent B',
          runtimeType: 'claude',
          createdAt: 1,
          updatedAt: 1,
        },
      ]
      repos = [
        {
          id: 'repo-git',
          repoType: 'git',
          computerId: null,
          gitUrl: 'git@example/repo.git',
          branch: 'main',
          credentialIds: [],
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'repo-local',
          repoType: 'local_path',
          computerId: 'computer-a',
          localPath: '/srv/repo',
          credentialIds: [],
          createdAt: 1,
          updatedAt: 1,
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
      return requestUrl.searchParams.get('ref') === 'attachment://attachment-qa'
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
      return send(res, 200, {
        items: [
          {
            id: 101,
            name: 'BPR 5 验收清单',
            repoIds: ['repo-qa'],
            order: 1,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      })
    if (req.url === '/api/collection/list') return send(res, 200, { items: [] })
    if (acceptance && req.url === '/api/memory/list')
      return send(res, 200, {
        effectiveContext: { capacityChars: 20000, usedChars: 18 },
        items: [
          {
            id: 1,
            agentId: 'agent-qa',
            content: '中心 Memory 验收数据',
            maintainedBy: 'human',
            createdTaskId: 'task-qa',
            lastUsedTaskId: 'task-qa',
            lastActivatedAt: 1,
            createdAt: 1,
            updatedAt: 1,
            deletedAt: null,
            status: 'active',
            rank: 1,
            contentChars: 18,
          },
        ],
      })
    if (acceptance && req.url === '/api/usage/generate') {
      if (params.computerId !== 'computer-qa') {
        return send(res, 400, { code: 'InvalidComputer', message: 'Expected computer-qa' })
      }
      return send(res, 200, {
        generatedAt: Date.now(),
        durationMs: 10,
        since: '2026-08-07',
        until: '2026-08-13',
        timezone: 'Asia/Shanghai',
        ccusageVersion: 'acceptance',
        sources: [],
        taskUsage: [
          {
            taskId: 'task-qa',
            taskTitle: 'BPR 5 APK 验收',
            agentId: 'agent-qa',
            agentDisplayName: 'BPR 5 Agent',
            runtimeType: 'claude',
            sessionCount: 1,
            inputTokens: 100,
            outputTokens: 20,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            totalTokens: 120,
            cacheHitRate: 0,
          },
        ],
        attribution: {
          matchedSessions: 1,
          totalSessions: 1,
          matchedTokens: 120,
          totalSessionTokens: 120,
          sessionTokenCoverage: 1,
        },
      })
    }
    if (req.url === '/api/computer/list')
      return send(res, 200, { items: computers.length ? computers : computer ? [computer] : [] })
    if (req.url === '/api/computer/create') {
      computer = {
        id: 'computer-1',
        displayName: params.displayName,
        deletedAt: null,
        createdAt: 1,
        updatedAt: 1,
      }
      return send(res, 200, {
        computerId: 'computer-1',
        installCommand:
          "sudo bash daemon/install.sh --server-url 'http://127.0.0.1:9628' --computer-id 'computer-1'",
      })
    }
    if (req.url === '/api/computer/get') {
      return computer
        ? send(res, 200, computer)
        : send(res, 404, { code: 'ComputerNotFound', message: 'not found' })
    }
    if (req.url === '/api/computer/rename') {
      computer = { ...computer, displayName: params.displayName, updatedAt: 2 }
      return send(res, 200, computer)
    }
    if (req.url === '/api/computer/delete') {
      computer = { ...computer, deletedAt: Date.now() }
      return send(res, 200, { deleted: true })
    }

    if (acceptance && req.url === '/api/task/list') {
      return send(res, 200, {
        items: [
          {
            id: 'task-qa',
            num: 462,
            repoId: 'repo-qa',
            title: 'BPR 5 APK 验收',
            description: '[acceptance.txt](attachment://attachment-qa)',
            status: 'open',
            agentIds: ['agent-qa'],
            pausedAgentIds: [],
            executorAgentId: 'agent-qa',
            reviewerAgentId: null,
            workflowStage: 'developing',
            privilegedMode: false,
            lastEventId: 1,
            createdAt: 1,
            updatedAt: 1,
            closedAt: null,
          },
        ],
      })
    }
    if (taskSession && req.url === '/api/task/list') {
      return send(res, 200, {
        items: ['task-git', 'task-local'].map((id, index) => ({
          id,
          num: index + 1,
          repoId: id === 'task-git' ? 'repo-git' : 'repo-local',
          title: id === 'task-git' ? 'Git Task' : 'Local Task',
          status: 'open',
          agentIds: ['agent-a'],
          pausedAgentIds: [],
          executorAgentId: 'agent-a',
          reviewerAgentId: null,
          workflowStage: 'developing',
          privilegedMode: false,
          lastEventId: taskEventVersion,
          createdAt: 1,
          updatedAt: taskEventVersion,
          closedAt: null,
        })),
      })
    }
    if (req.url === '/api/task/list') return send(res, 200, { items: [] })
    if (acceptance && req.url === '/api/task/get' && params.id === 'task-qa') {
      return send(res, 200, {
        id: 'task-qa',
        num: 462,
        repoId: 'repo-qa',
        title: 'BPR 5 APK 验收',
        description: '[acceptance.txt](attachment://attachment-qa)',
        status: 'open',
        agentIds: ['agent-qa'],
        pausedAgentIds: [],
        executorAgentId: 'agent-qa',
        reviewerAgentId: null,
        workflowStage: 'developing',
        privilegedMode: false,
        lastEventId: 1,
        createdAt: 1,
        updatedAt: 1,
        closedAt: null,
      })
    }
    if (taskSession && req.url === '/api/task/get') {
      const local = params.id === 'task-local'
      return send(res, 200, {
        id: params.id,
        num: local ? 2 : 1,
        repoId: local ? 'repo-local' : 'repo-git',
        title: local ? 'Local Task' : 'Git Task',
        status: 'open',
        agentIds: ['agent-a'],
        pausedAgentIds: [],
        executorAgentId: 'agent-a',
        reviewerAgentId: null,
        workflowStage: 'developing',
        privilegedMode: false,
        lastEventId: taskEventVersion,
        createdAt: 1,
        updatedAt: taskEventVersion,
        closedAt: null,
      })
    }
    if (taskSession && req.url === '/api/task/getEvents') {
      const events = [
        {
          id: 1,
          taskId: params.taskId,
          type: 'comment',
          authorId: 'boss',
          authorType: 'human',
          createdAt: 1,
          content: 'central event one',
        },
        ...(taskEventVersion > 1
          ? [
              {
                id: 2,
                taskId: params.taskId,
                type: 'comment',
                authorId: 'boss',
                authorType: 'human',
                createdAt: 2,
                content: 'central event two',
              },
            ]
          : []),
      ]
      return send(res, 200, {
        items: events.filter((event) => event.id > (params.afterEventId ?? 0)),
      })
    }
    if (taskSession && req.url === '/api/task/updateAgents')
      return send(res, 200, {
        id: params.id,
        num: 1,
        repoId: 'repo-git',
        title: 'Git Task',
        status: 'open',
        agentIds: ['agent-a', 'agent-b'],
        pausedAgentIds: [],
        executorAgentId: 'agent-a',
        reviewerAgentId: null,
        workflowStage: 'developing',
        privilegedMode: false,
        lastEventId: taskEventVersion,
        createdAt: 1,
        updatedAt: 2,
        closedAt: null,
      })
    if (acceptance && req.url === '/api/session/list') return send(res, 200, { items: [] })
    if (taskSession && req.url === '/api/session/list')
      return send(res, 200, {
        items: [
          {
            id: 'session-1',
            taskId: 'task-git',
            agentId: 'agent-a',
            computerId: 'computer-b',
            desiredState: 'active',
            desiredReason: 'task_lifecycle',
            lastStatus: 'failed',
            lastStatusAt: 1000,
            createdAt: 1,
            updatedAt: 2,
            desiredEndedAt: null,
          },
        ],
      })
    if (req.url === '/api/session/list') return send(res, 200, { items: [] })
    if (taskSession && req.url === '/api/session/get')
      return send(res, 200, {
        id: 'session-1',
        taskId: 'task-git',
        agentId: 'agent-a',
        computerId: 'computer-b',
        desiredState: 'active',
        desiredReason: 'task_lifecycle',
        lastStatus: 'failed',
        lastStatusAt: 1000,
        createdAt: 1,
        updatedAt: 2,
        desiredEndedAt: null,
      })
    if (taskSession && req.url === '/api/session/close')
      return send(res, 503, { code: 'OutcomeUnknown', message: 'unknown' })
    if (
      taskSession &&
      (req.url === '/api/session/gitStatus' || req.url === '/api/session/contextUsage')
    )
      return send(
        res,
        200,
        req.url.endsWith('gitStatus')
          ? { status: 'not_git' }
          : { status: 'unavailable', runtime: 'claude', reason: 'not_running' },
      )
    if (req.url === '/api/modelProvider/list') return send(res, 200, { items: [] })
    if (req.url === '/api/credential/list') return send(res, 200, { items: [] })
    if (req.url === '/api/agent/list') return send(res, 200, { items: agents })
    if (req.url === '/api/agent/create') {
      const created = {
        id: params.id,
        computerId: params.computerId,
        displayName: params.id,
        providerId: params.providerId ?? null,
        builtinModel: params.builtinModel ?? null,
        description: params.description ?? '',
        runtimeType: params.runtimeType ?? 'claude',
        order: params.order ?? null,
        createdAt: 3,
        updatedAt: 3,
      }
      agents.push(created)
      return send(res, 200, created)
    }
    if (req.url === '/api/agent/copy') {
      const source = agents.find((agent) => agent.id === params.sourceAgentId)
      const created = {
        ...source,
        id: params.id,
        displayName: params.id,
        computerId: params.computerId,
        createdAt: 4,
        updatedAt: 4,
      }
      agents.push(created)
      return send(res, 200, created)
    }
    if (req.url === '/api/repo/list') return send(res, 200, { items: repos })
    if (req.url === '/api/repo/create') {
      const created = {
        id: params.id,
        repoType: params.repoType,
        computerId: params.computerId ?? null,
        gitUrl: params.gitUrl ?? null,
        branch: params.branch ?? 'main',
        description: params.description ?? null,
        subdirectory: params.subdirectory ?? null,
        localPath: params.localPath ?? null,
        allowInitScript: params.allowInitScript ?? false,
        initSh: params.initSh ?? null,
        workdirCacheJson: params.workdirCacheJson ?? null,
        credentialIds: params.credentialIds ?? [],
        createdAt: 3,
        updatedAt: 3,
      }
      repos.push(created)
      return send(res, 200, created)
    }
    if (req.url === '/api/computer/status') {
      if (taskSession && params.computerId === 'computer-b')
        return send(res, 503, { code: 'ComputerOffline', message: 'offline' })
      return offline
        ? send(res, 503, { code: 'ComputerOffline', message: 'offline' })
        : send(res, 200, { ok: true, computerId: params.computerId })
    }
    if (req.url === '/api/computer/resource') {
      return offline
        ? send(res, 503, { code: 'ComputerOffline', message: 'offline' })
        : send(res, 200, resource)
    }
    if (req.url === '/api/computer/runtimeInfo') {
      if (offline || (ownership && params.computerId === 'computer-b')) {
        return send(res, 503, { code: 'ComputerOffline', message: 'offline' })
      }
      if (ownership && params.computerId === 'computer-a') {
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
      return send(res, 200, runtimeInfo)
    }
    if (req.url === '/api/runtime/listModels') {
      if (offline || (ownership && params.computerId === 'computer-b')) {
        return send(res, 503, { code: 'ComputerOffline', message: 'offline' })
      }
      return send(res, 200, {
        supported: true,
        loggedIn: true,
        account: { email: 'test@example.com' },
        items: [{ value: '', displayName: 'Claude Default', description: 'Runtime default model' }],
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
