import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerUploadCommands } from '../../src/cli/commands/upload.js'
import { setGlobalOpts } from '../../src/cli/shared.js'

describe('upload CLI errors', () => {
  const servers: ReturnType<typeof createServer>[] = []
  const originalPort = process.env.BEECODEAI_PORT
  const originalTimeout = process.env.BEECODEAI_UPLOAD_TIMEOUT_MS
  const dirs: string[] = []

  afterEach(() => {
    servers.splice(0).forEach((server) => {
      server.close()
    })
    if (originalPort === undefined) delete process.env.BEECODEAI_PORT
    else process.env.BEECODEAI_PORT = originalPort
    if (originalTimeout === undefined) delete process.env.BEECODEAI_UPLOAD_TIMEOUT_MS
    else process.env.BEECODEAI_UPLOAD_TIMEOUT_MS = originalTimeout
    dirs.splice(0).forEach((dir) => {
      rmSync(dir, { recursive: true, force: true })
    })
    vi.restoreAllMocks()
  })

  it('prints one structured PayloadTooLarge error to stderr and exits nonzero in JSON mode', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(413, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code: 'PayloadTooLarge', message: 'too large', max_bytes: 1024 }))
    })
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('server did not bind')
    process.env.BEECODEAI_PORT = String(address.port)
    const dir = mkdtempSync(join(tmpdir(), 'beecodeai-upload-cli-'))
    dirs.push(dir)
    const file = join(dir, 'too-large.bin')
    writeFileSync(file, 'x')
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    setGlobalOpts({ json: true })
    const program = new Command()
    registerUploadCommands(program)

    await program.parseAsync(['node', 'beecodeai', 'upload', '--file', file])

    expect(exit).toHaveBeenCalledWith(1)
    expect(stdout).not.toHaveBeenCalled()
    expect(stderr).toHaveBeenCalledTimes(1)
    expect(JSON.parse(stderr.mock.calls[0][0] as string)).toEqual({
      code: 'PayloadTooLarge',
      message: 'too large',
      status: 413,
      max_bytes: 1024,
    })
  })

  it('destroys a stalled upload and reports Timeout', async () => {
    const server = createServer(() => undefined)
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('server did not bind')
    process.env.BEECODEAI_PORT = String(address.port)
    process.env.BEECODEAI_UPLOAD_TIMEOUT_MS = '10'
    const dir = mkdtempSync(join(tmpdir(), 'beecodeai-upload-timeout-'))
    dirs.push(dir)
    const file = join(dir, 'stalled.bin')
    writeFileSync(file, 'x')
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    setGlobalOpts({ json: true })
    const program = new Command()
    registerUploadCommands(program)

    await program.parseAsync(['node', 'beecodeai', 'upload', '--file', file])

    expect(JSON.parse(stderr.mock.calls[0][0] as string)).toMatchObject({
      code: 'Timeout',
      status: 408,
    })
  })
})
