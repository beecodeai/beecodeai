import { type ChildProcess, spawn } from 'node:child_process'
import { createServer } from 'node:net'
import type { RequestFact } from '../../request-fact'

export function runCommand(
  command: string,
  args: string[],
  options: { cwd: string },
): Promise<{ code: 0 }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, stdio: 'ignore', shell: false })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolve({ code })
      else
        reject(
          new Error(
            `${command} exited with ${code === null ? `signal ${signal}` : `exit ${code}`}`,
          ),
        )
    })
  })
}

export function startManagedProcess(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; onRequestFact?: (fact: RequestFact) => void },
): ChildProcess {
  const { onRequestFact, ...spawnOptions } = options
  const child = spawn(command, args, {
    ...spawnOptions,
    env: { ...spawnOptions.env, ...(onRequestFact ? { BEECODEAI_REQUEST_FACT_FD: '3' } : {}) },
    stdio: onRequestFact ? ['ignore', 'ignore', 'ignore', 'pipe'] : 'ignore',
    shell: false,
  })
  if (onRequestFact) {
    const stream = child.stdio[3]
    if (!stream || !('setEncoding' in stream)) throw new Error('Request fact pipe was not created')
    let buffer = ''
    stream.setEncoding('utf8')
    stream.on('data', (chunk: string) => {
      buffer += chunk
      for (;;) {
        const index = buffer.indexOf('\n')
        if (index < 0) break
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (!line) continue
        try {
          onRequestFact(JSON.parse(line) as RequestFact)
        } catch {
          onRequestFact({
            endpointRole: 'daemon',
            requestId: 'invalid',
            method: 'INVALID',
            path: '/invalid',
            status: 0,
            at: Date.now(),
          })
        }
      }
    })
  }
  return child
}

export async function stopManagedProcess(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([
    new Promise<void>((resolve) => child.once('exit', () => resolve())),
    new Promise<void>((resolve) =>
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        child.once('exit', () => resolve())
      }, timeoutMs),
    ),
  ])
}

export async function killManagedProcess(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error('SIGKILL process exit deadline exceeded')),
      timeoutMs,
    )
    child.once('exit', () => {
      clearTimeout(timeout)
      resolve()
    })
    child.kill('SIGKILL')
  })
}

export function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        reject(new Error('Failed to reserve loopback port'))
        return
      }
      const { port } = address
      server.close((error) => (error ? reject(error) : resolve(port)))
    })
  })
}
