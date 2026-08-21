import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'

const pidFile = process.argv[2]
if (!pidFile) throw new Error('pid file is required')

const child = spawn(
  process.execPath,
  ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 60_000)"],
  { stdio: 'ignore' },
)
writeFileSync(pidFile, JSON.stringify({ parentPid: process.pid, childPid: child.pid }))
setInterval(() => {}, 60_000)
