import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const input = createInterface({ input: process.stdin, terminal: false })

input.on('line', (line) => {
  void handleLine(line)
})

async function handleLine(line) {
  let request
  try {
    request = JSON.parse(line)
  } catch {
    return
  }
  if (request.method === 'notifications/initialized') return
  if (request.id === undefined) return
  try {
    let result
    if (request.method === 'initialize') {
      result = {
        protocolVersion: request.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'beecode-claude-verifier', version: '1.0.0' },
      }
    } else if (request.method === 'tools/list') {
      result = {
        tools: [
          {
            name: 'managed_sleep',
            description: 'Sleeps for the requested number of seconds.',
            inputSchema: {
              type: 'object',
              properties: { seconds: { type: 'number', minimum: 1, maximum: 10 } },
              required: ['seconds'],
              additionalProperties: false,
            },
          },
          {
            name: 'session_probe',
            description: 'Returns the current managed session environment and working directory.',
            inputSchema: {
              type: 'object',
              properties: {},
              additionalProperties: false,
            },
          },
        ],
      }
    } else if (request.method === 'tools/call' && request.params?.name === 'managed_sleep') {
      const seconds = Math.max(1, Math.min(10, Number(request.params.arguments?.seconds) || 10))
      await runSleep(seconds)
      result = { content: [{ type: 'text', text: `slept ${seconds} seconds` }] }
    } else if (request.method === 'tools/call' && request.params?.name === 'session_probe') {
      result = {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              beecodeaiEnvKeys: Object.keys(process.env)
                .filter((key) => key.startsWith('BEECODEAI_'))
                .sort(),
              path: process.env.PATH,
              marker: process.env.CLAUDE_SESSION_MARKER,
              workdir: process.cwd(),
            }),
          },
        ],
      }
    } else {
      throw new Error(`unsupported method: ${request.method}`)
    }
    respond({ jsonrpc: '2.0', id: request.id, result })
  } catch (error) {
    respond({
      jsonrpc: '2.0',
      id: request.id,
      error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
    })
  }
}

function runSleep(seconds) {
  return new Promise((resolve, reject) => {
    const child = spawn('sleep', [String(seconds)], { stdio: 'ignore' })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`sleep exited code=${code ?? 'null'} signal=${signal ?? 'null'}`))
    })
  })
}

function respond(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}
