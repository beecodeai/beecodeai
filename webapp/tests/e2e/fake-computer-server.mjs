import http from 'node:http'

const port = Number(process.env.FAKE_SERVER_PORT || 19630)
let offline = false
let computer = null
const requests = []
const body = (req) =>
  new Promise((resolve) => {
    let data = ''
    req.on('data', (c) => (data += c))
    req.on('end', () => resolve(data ? JSON.parse(data) : {}))
  })
const send = (res, status, value) => {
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
    const params = await body(req)
    requests.push({ method: req.method, path: req.url, body: params })
    if (req.url === '/__test/offline') {
      offline = true
      return send(res, 200, { ok: true })
    }
    if (req.method !== 'POST')
      return send(res, 405, { code: 'MethodNotAllowed', message: 'POST only' })
    if (req.url === '/api/server/health')
      return send(res, 200, { service: 'beecodeai-server', version: 'test', ready: true })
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
    if (req.url === '/api/computer/get')
      return computer
        ? send(res, 200, computer)
        : send(res, 404, { code: 'ComputerNotFound', message: 'not found' })
    if (req.url === '/api/computer/rename') {
      computer = { ...computer, display_name: params.display_name, updated_at: 2 }
      return send(res, 200, computer)
    }
    if (req.url === '/api/computer/delete') {
      computer = { ...computer, deleted_at: Date.now() }
      return send(res, 200, { deleted: true })
    }
    if (req.url === '/api/computer/status')
      return offline
        ? send(res, 503, { code: 'ComputerOffline', message: 'offline' })
        : send(res, 200, { online: true })
    if (req.url === '/api/computer/resource')
      return offline
        ? send(res, 503, { code: 'ComputerOffline', message: 'offline' })
        : send(res, 200, { active_session_count: 0 })
    if (req.url === '/api/computer/runtime_info')
      return offline
        ? send(res, 503, { code: 'ComputerOffline', message: 'offline' })
        : send(res, 200, { runtime_infos: [{ type: 'claude' }] })
    return send(res, 500, {
      code: 'UnexpectedRoute',
      message: `Unexpected ${req.url}`,
      data: { requests },
    })
  })
  .listen(port, '127.0.0.1', () => console.log(`fake computer server ${port}`))
