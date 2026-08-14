import { type ChildProcess, spawn } from 'node:child_process'
import { createServer } from 'node:net'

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
  options: { cwd: string; env: NodeJS.ProcessEnv },
): ChildProcess {
  return spawn(command, args, { ...options, stdio: 'ignore', shell: false })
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
