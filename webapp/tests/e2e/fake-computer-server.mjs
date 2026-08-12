import http from 'node:http'

const port = Number(process.env.FAKE_SERVER_PORT || 19630)
let offline = false
let ownership = false
let computer = null
let computers = []
let agents = []
let repos = []
const requests = []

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

function send(res, status, value) {
  res.writeHead(status, {
    'content-type': 'application/json',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type,x-request-id',
  })
  res.end(JSON.stringify(value))
}

http
  .createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'POST,OPTIONS',
        'access-control-allow-headers': 'content-type,x-request-id',
      })
      return res.end()
    }

    const params = await readBody(req)
    requests.push({ method: req.method, path: req.url, body: params, headers: req.headers })

    if (req.url === '/__test/reset') {
      offline = false
      ownership = false
      computer = null
      computers = []
      agents = []
      repos = []
      requests.length = 0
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
    if (req.url === '/__test/offline') {
      offline = true
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/requests') return send(res, 200, requests)
    if (req.method !== 'POST') {
      return send(res, 405, { code: 'MethodNotAllowed', message: 'POST only' })
    }
    if (req.url === '/api/server/health') {
      return send(res, 200, { service: 'beecodeai-server', version: 'test', ready: true })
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
  .listen(port, '127.0.0.1', () => console.log(`fake computer server ${port}`))
