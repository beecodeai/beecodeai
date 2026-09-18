/**
 * Minimal stdio MCP fixture for the Claude Worker isolation verifier.
 *
 * The verifier points each Session workdir's `.mcp.json` at this file. The probe
 * reports only the marker injected by that Session's `.claude/settings.json` and
 * the MCP process working directory, so the verifier can assert that concurrent
 * Claude Workers keep settings, MCP process environment and workdir isolated.
 */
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
            name: 'session_probe',
            description: 'Returns the current managed session marker and working directory.',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          },
        ],
      }
    } else if (request.method === 'tools/call' && request.params?.name === 'session_probe') {
      result = {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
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

function respond(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}
