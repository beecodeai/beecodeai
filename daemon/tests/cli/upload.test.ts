import { once } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerAttachmentCommands } from '../../src/cli/commands/upload.js'
import { setGlobalOpts } from '../../src/cli/shared.js'
import { clearTestSessionContext, setTestSessionContext } from '../helpers/session-context'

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
    clearTestSessionContext()
    vi.restoreAllMocks()
  })

  it('registers the complete explicit attachment command surface', () => {
    const program = new Command()
    registerAttachmentCommands(program)
    const attachment = program.commands.find((command) => command.name() === 'attachment')
    expect(attachment?.commands.map((command) => command.name())).toEqual([
      'upload',
      'get',
      'download',
      'delete',
    ])
  })

  it('prints one structured PayloadTooLarge error to stderr and exits nonzero in JSON mode', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(413, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code: 'PayloadTooLarge', message: 'too large', maxBytes: 1024 }))
    })
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('server did not bind')
    setTestSessionContext({ serverUrl: `http://127.0.0.1:${address.port}` })
    const dir = mkdtempSync(join(tmpdir(), 'beecodeai-upload-cli-'))
    dirs.push(dir)
    const file = join(dir, 'too-large.bin')
    writeFileSync(file, 'x')
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    setGlobalOpts({ json: true })
    const program = new Command()
    registerAttachmentCommands(program)

    await program.parseAsync(['node', 'beecodeai', 'attachment', 'upload', '--file', file])

    expect(exit).toHaveBeenCalledWith(1)
    expect(stdout).not.toHaveBeenCalled()
    expect(stderr).toHaveBeenCalledTimes(1)
    expect(JSON.parse(stderr.mock.calls[0][0] as string)).toEqual({
      code: 'PayloadTooLarge',
      message: 'too large',
      status: 413,
      maxBytes: 1024,
    })
  })

  it('destroys a stalled upload and reports Timeout', async () => {
    const server = createServer(() => undefined)
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('server did not bind')
    setTestSessionContext({ serverUrl: `http://127.0.0.1:${address.port}` })
    process.env.BEECODEAI_UPLOAD_TIMEOUT_MS = '10'
    const dir = mkdtempSync(join(tmpdir(), 'beecodeai-upload-timeout-'))
    dirs.push(dir)
    const file = join(dir, 'stalled.bin')
    writeFileSync(file, 'x')
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    setGlobalOpts({ json: true })
    const program = new Command()
    registerAttachmentCommands(program)

    await program.parseAsync(['node', 'beecodeai', 'attachment', 'upload', '--file', file])

    expect(JSON.parse(stderr.mock.calls[0][0] as string)).toMatchObject({
      code: 'Timeout',
      status: 408,
    })
  })

  it('uploads multipart file and exact Session context only to Server', async () => {
    let requestBody = Buffer.alloc(0)
    let requestPath = ''
    let contentType = ''
    const server = createServer((req, res) => {
      requestPath = req.url ?? ''
      contentType = String(req.headers['content-type'])
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        requestBody = Buffer.concat(chunks)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'attachment-a',
            attachmentRef: 'attachment://20260813/note.txt',
            filename: 'note.txt',
            mediaType: 'text/plain',
            sizeBytes: 5,
          }),
        )
      })
    })
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('server did not bind')
    setTestSessionContext({
      serverUrl: `http://127.0.0.1:${address.port}/control`,
      sessionId: 'session-upload',
      taskId: 'task-upload',
    })
    const dir = mkdtempSync(join(tmpdir(), 'beecodeai-upload-context-'))
    dirs.push(dir)
    const file = join(dir, 'note.txt')
    writeFileSync(file, 'hello')
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    setGlobalOpts({ json: false })
    const program = new Command()
    registerAttachmentCommands(program)

    await program.parseAsync(['node', 'beecodeai', 'attachment', 'upload', '--file', file])

    expect(requestPath).toBe('/control/api/attachment/upload')
    expect(contentType).toMatch(/^multipart\/form-data; boundary=/)
    const body = requestBody.toString('utf8')
    expect(body).toContain('name="sessionId"\r\n\r\nsession-upload')
    expect(body).toContain('name="taskId"\r\n\r\ntask-upload')
    expect(body).toContain('name="file"; filename="note.txt"')
    expect(body).toContain('\r\n\r\nhello\r\n')
    expect(stdout).toHaveBeenCalledWith('上传成功: attachment://20260813/note.txt')
  })

  it.each([
    [
      'get',
      ['--id', 'attachment-a'],
      '/api/attachment/get',
      { sessionId: 'session-a', taskId: 'task-a', id: 'attachment-a' },
    ],
    [
      'delete',
      ['--id', 'attachment-a'],
      '/api/attachment/delete',
      { sessionId: 'session-a', taskId: 'task-a', id: 'attachment-a' },
    ],
  ] as const)('sends attachment %s with exact Session context', async (command, args, expectedPath, expectedBody) => {
    let requestPath = ''
    let requestBody: unknown
    const server = createServer((req, res) => {
      requestPath = req.url ?? ''
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        requestBody = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })
    })
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('server did not bind')
    setTestSessionContext({
      serverUrl: `http://127.0.0.1:${address.port}`,
      sessionId: 'session-a',
      taskId: 'task-a',
    })
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    setGlobalOpts({ json: true })
    const program = new Command()
    registerAttachmentCommands(program)

    await program.parseAsync(['node', 'beecodeai', 'attachment', command, ...args])

    expect(requestPath).toBe(expectedPath)
    expect(requestBody).toEqual(expectedBody)
  })

  it('downloads binary bytes through Server and atomically creates the requested output', async () => {
    let requestBody: unknown
    let sessionContextHeader = ''
    const server = createServer((req, res) => {
      sessionContextHeader = String(req.headers['x-beecodeai-session-context'] ?? '')
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        requestBody = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': '5',
          'X-Attachment-Filename': 'server-note.txt',
          'X-Attachment-Media-Type': 'text/plain',
        })
        res.end('hello')
      })
    })
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('server did not bind')
    setTestSessionContext({
      serverUrl: `http://127.0.0.1:${address.port}`,
      sessionId: 'session-download',
      taskId: 'task-download',
    })
    const dir = mkdtempSync(join(tmpdir(), 'beecodeai-download-'))
    dirs.push(dir)
    const target = join(dir, 'chosen-name.bin')
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    setGlobalOpts({ json: true })
    const program = new Command()
    registerAttachmentCommands(program)

    await program.parseAsync([
      'node',
      'beecodeai',
      'attachment',
      'download',
      '--ref',
      'attachment://20260813/note.txt',
      '--output',
      target,
    ])

    expect(requestBody).toEqual({
      taskId: 'task-download',
      attachmentRef: 'attachment://20260813/note.txt',
    })
    expect(JSON.parse(Buffer.from(sessionContextHeader, 'base64url').toString('utf8'))).toEqual({
      serverUrl: `http://127.0.0.1:${address.port}`,
      daemonUrl: 'http://127.0.0.1:9689',
      sessionId: 'session-download',
      agentId: 'example',
      taskId: 'task-download',
    })
    expect(readFileSync(target)).toEqual(Buffer.from('hello'))
    expect(readdirSync(dir)).toEqual(['chosen-name.bin'])
  })

  it.each([
    ['space in filename', 'bad name.txt', 'text/plain'],
    ['non-ASCII filename', 'é.txt', 'text/plain'],
    ['overlong filename', `${'a'.repeat(125)}.txt`, 'text/plain'],
    ['path filename', '../bad.txt', 'text/plain'],
    ['invalid media type', 'valid.txt', 'not-a-mime'],
  ])('rejects %s before creating a download file', async (_name, filename, mediaType) => {
    const server = createServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': '5',
        'X-Attachment-Filename': filename,
        'X-Attachment-Media-Type': mediaType,
      })
      res.end('hello')
    })
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('server did not bind')
    setTestSessionContext({ serverUrl: `http://127.0.0.1:${address.port}` })
    const dir = mkdtempSync(join(tmpdir(), 'beecodeai-download-invalid-headers-'))
    dirs.push(dir)
    const target = join(dir, 'target.txt')
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    setGlobalOpts({ json: true })
    const program = new Command()
    registerAttachmentCommands(program)

    await program.parseAsync([
      'node',
      'beecodeai',
      'attachment',
      'download',
      '--ref',
      'attachment://20260813/invalid.txt',
      '--output',
      target,
    ])

    expect(existsSync(target)).toBe(false)
    expect(readdirSync(dir)).toEqual([])
    expect(JSON.parse(stderr.mock.calls[0][0] as string)).toMatchObject({
      code: 'InvalidAttachmentResponse',
      status: 502,
    })
  })

  it('refuses to overwrite an existing download target', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': '3',
        'X-Attachment-Filename': 'new.txt',
        'X-Attachment-Media-Type': 'text/plain',
      })
      res.end('new')
    })
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('server did not bind')
    setTestSessionContext({ serverUrl: `http://127.0.0.1:${address.port}` })
    const dir = mkdtempSync(join(tmpdir(), 'beecodeai-download-existing-'))
    dirs.push(dir)
    const target = join(dir, 'existing.txt')
    writeFileSync(target, 'old')
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    setGlobalOpts({ json: true })
    const program = new Command()
    registerAttachmentCommands(program)

    await program.parseAsync([
      'node',
      'beecodeai',
      'attachment',
      'download',
      '--ref',
      'attachment://20260813/new.txt',
      '--output',
      target,
    ])

    expect(readFileSync(target, 'utf8')).toBe('old')
    expect(readdirSync(dir)).toEqual(['existing.txt'])
  })

  it('reports a structured download error before writing any file', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({ code: 'AttachmentNotFound', message: 'missing', data: { ref: 'x' } }),
      )
    })
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('server did not bind')
    setTestSessionContext({ serverUrl: `http://127.0.0.1:${address.port}` })
    const dir = mkdtempSync(join(tmpdir(), 'beecodeai-download-error-'))
    dirs.push(dir)
    const target = join(dir, 'missing.txt')
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    setGlobalOpts({ json: true })
    const program = new Command()
    registerAttachmentCommands(program)

    await program.parseAsync([
      'node',
      'beecodeai',
      'attachment',
      'download',
      '--ref',
      'attachment://20260813/missing.txt',
      '--output',
      target,
    ])

    expect(existsSync(target)).toBe(false)
    expect(readdirSync(dir)).toEqual([])
    expect(JSON.parse(stderr.mock.calls[0][0] as string)).toEqual({
      code: 'AttachmentNotFound',
      message: 'missing',
      status: 404,
      data: { ref: 'x' },
    })
  })

  it('removes the temporary file when a binary response is interrupted', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': '10',
        'X-Attachment-Filename': 'partial.txt',
        'X-Attachment-Media-Type': 'text/plain',
      })
      res.write('part')
      res.destroy()
    })
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('server did not bind')
    setTestSessionContext({ serverUrl: `http://127.0.0.1:${address.port}` })
    const dir = mkdtempSync(join(tmpdir(), 'beecodeai-download-interrupted-'))
    dirs.push(dir)
    const target = join(dir, 'partial.txt')
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    setGlobalOpts({ json: true })
    const program = new Command()
    registerAttachmentCommands(program)

    await program.parseAsync([
      'node',
      'beecodeai',
      'attachment',
      'download',
      '--ref',
      'attachment://20260813/partial.txt',
      '--output',
      target,
    ])

    expect(existsSync(target)).toBe(false)
    expect(readdirSync(dir)).toEqual([])
  })
})
