import { fileURLToPath } from 'node:url'
import { normalizeAccount } from './account.js'
import { openDatabase, resolveServerDatabaseUrl, type ServerDatabase } from './db/database.js'
import { HumanAuthService } from './human-auth.js'
import { PasswordSchema } from './human-auth-shared.js'
import { HumanSessionRevocations } from './human-session-revocations.js'
import { RpcError } from './rpc.js'

interface RecoveryIo {
  readPassword(prompt: string): Promise<string>
  write(message: string): void
  writeError(message: string): void
}

interface RecoveryDependencies {
  openDatabase(): Promise<ServerDatabase>
  io: RecoveryIo
}

function accountArgument(argv: readonly string[]): string | null {
  const index = argv.indexOf('--account')
  if (
    index < 0 ||
    index === argv.length - 1 ||
    argv.filter((value) => value === '--account').length !== 1
  )
    return null
  return argv[index + 1] ?? null
}

export async function runAuthRecovery(
  argv: readonly string[],
  dependencies: RecoveryDependencies,
): Promise<number> {
  const rawAccount = accountArgument(argv)
  if (rawAccount === null) {
    dependencies.io.writeError('Usage: auth:recover -- --account <username|email>')
    return 2
  }
  let account: string
  try {
    account = normalizeAccount(rawAccount)
  } catch {
    dependencies.io.writeError('Account is invalid')
    return 2
  }
  let password: string
  let confirmation: string
  try {
    password = await dependencies.io.readPassword('New password: ')
    confirmation = await dependencies.io.readPassword('Confirm new password: ')
  } catch {
    dependencies.io.writeError('Unable to read password from the terminal')
    return 2
  }
  const parsedPassword = PasswordSchema.safeParse(password)
  if (!parsedPassword.success) {
    dependencies.io.writeError('Password must contain 8 to 128 characters')
    return 2
  }
  if (password !== confirmation) {
    dependencies.io.writeError('Passwords do not match')
    return 2
  }
  let database: ServerDatabase | null = null
  try {
    database = await dependencies.openDatabase()
    const service = new HumanAuthService(database.orm, {
      publicUrl: 'http://localhost',
      sessionRevocations: new HumanSessionRevocations(),
    })
    await service.recoverAccount(account, password)
    dependencies.io.write('Account recovered; all existing Human sessions were revoked.')
    return 0
  } catch (error) {
    if (error instanceof RpcError && error.code === 'AccountNotFound') {
      dependencies.io.writeError('Account not found')
      return 2
    }
    dependencies.io.writeError('Account recovery failed because the database operation failed')
    return 1
  } finally {
    // CLI 结束即释放：关闭失败（连接已断 / EBADF 一类）不影响已决定的退出码。
    await database?.close().catch(() => undefined)
  }
}

/**
 * 交互读取隐藏口令：需要 TTY。自动化喂入时每个提示要分次写入（两个提示之间留间隔），
 * 同一 chunk 里换行之后的字符会被丢弃，下一个提示会一直等。
 */
async function readHiddenPassword(prompt: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stdin.setRawMode)
    throw new Error('A TTY is required')
  process.stdout.write(prompt)
  process.stdin.setEncoding('utf8')
  process.stdin.setRawMode(true)
  process.stdin.resume()
  return new Promise<string>((resolve, reject) => {
    let value = ''
    const finish = (error?: Error) => {
      process.stdin.off('data', onData)
      process.stdin.setRawMode(false)
      process.stdin.pause()
      process.stdout.write('\n')
      if (error) reject(error)
      else resolve(value)
    }
    const onData = (chunk: string) => {
      for (const character of chunk) {
        if (character === '\r' || character === '\n') return finish()
        if (character === '\u0003') return finish(new Error('Interrupted'))
        if (character === '\u007f' || character === '\b') value = value.slice(0, -1)
        else value += character
      }
    }
    process.stdin.on('data', onData)
  })
}

async function main(): Promise<void> {
  const code = await runAuthRecovery(process.argv.slice(2), {
    openDatabase: async () => openDatabase(resolveServerDatabaseUrl()),
    io: {
      readPassword: readHiddenPassword,
      write: (message) => console.log(message),
      writeError: (message) => console.error(message),
    },
  })
  process.exitCode = code
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  main().catch(() => {
    console.error('Account recovery failed')
    process.exitCode = 1
  })
