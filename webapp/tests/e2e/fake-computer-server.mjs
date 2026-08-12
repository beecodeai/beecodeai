import http from 'node:http'

const port = Number(process.env.FAKE_SERVER_PORT || 19630)
let offline = false
let computer = null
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
      computer = null
      requests.length = 0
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
    if (req.url === '/api/computer/list') return send(res, 200, computer ? [computer] : [])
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
      return offline
        ? send(res, 503, { code: 'ComputerOffline', message: 'offline' })
        : send(res, 200, runtimeInfo)
    }
    return send(res, 500, {
      code: 'UnexpectedRoute',
      message: `Unexpected ${req.method} ${req.url}`,
      data: { requests },
    })
  })
  .listen(port, '127.0.0.1', () => console.log(`fake computer server ${port}`))
