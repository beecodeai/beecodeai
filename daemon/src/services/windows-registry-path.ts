/**
 * Windows 注册表 PATH 读取 —— 不依赖 PowerShell。
 *
 * 为什么要绕开 PowerShell：目标机器上装了 360 安全卫士，它会拦截
 * `powershell.exe`，采集只能干等超时（实测首次 status 因此 32.8 秒）。
 * `reg export` 是普通进程调用，不受影响（实测约 40ms）。
 *
 * `reg export` 的输出固定为 UTF-16LE + BOM，与代码页无关，因此不必处理 GBK。
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const REG_EXPORT_TIMEOUT_MS = 5_000

const ENVIRONMENT_KEYS = [
  'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
  'HKCU\\Environment',
] as const

/** 读取机器级 + 用户级 PATH（已展开 %VAR%），失败返回 undefined。 */
export async function readWindowsRegisteredPath(
  env: Readonly<Record<string, string>>,
): Promise<string | undefined> {
  const parts: string[] = []
  for (const key of ENVIRONMENT_KEYS) {
    const value = await exportValue(key, 'Path', env)
    if (value) parts.push(value)
  }
  const merged = parts.join(';')
  return merged.trim() ? merged : undefined
}

async function exportValue(
  key: string,
  name: string,
  env: Readonly<Record<string, string>>,
): Promise<string | undefined> {
  const file = join(tmpdir(), `beecodeai-reg-${randomUUID()}.txt`)
  try {
    await runReg(['export', key, file, '/y'])
    const text = await decodeRegExport(file)
    return readValue(text, name, env)
  } catch {
    return undefined
  } finally {
    await unlink(file).catch(() => undefined)
  }
}

function runReg(args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    // 绝对路径：避免 PATH 被裁剪时找不到 reg.exe
    const executable = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe')
    execFile(
      executable,
      [...args],
      { timeout: REG_EXPORT_TIMEOUT_MS, windowsHide: true },
      (error) => {
        if (error) reject(error)
        else resolve()
      },
    )
  })
}

/** reg export 输出为 UTF-16LE + BOM；兼容极少数 UTF-8 情况。 */
async function decodeRegExport(file: string): Promise<string> {
  const raw = await readFile(file)
  const utf16 = raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe
  return raw.toString(utf16 ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '')
}

/**
 * 从 reg 导出文本里取一个值。
 *
 * 两种形态：
 * - `"Path"=hex(2):25,00,53,...` —— REG_EXPAND_SZ，字节流是 UTF-16LE，需要展开 %VAR%
 * - `"Path"="C:\\..."`         —— REG_SZ，引号内的字符串，同样需要展开
 */
export function readValue(
  text: string,
  name: string,
  env: Readonly<Record<string, string>>,
): string | undefined {
  const body = findRawValue(text, name)
  if (body === undefined) return undefined
  if (body.startsWith('hex(2):')) {
    const bytes = body
      .slice('hex(2):'.length)
      .split(',')
      .map((part) => Number.parseInt(part.trim(), 16))
      .filter((byte) => Number.isInteger(byte))
    const decoded = Buffer.from(bytes).toString('utf16le').replace(/\0+$/, '')
    return expandWindowsVariables(decoded, env)
  }
  if (body.startsWith('"')) {
    const value = body.slice(1).replace(/"\s*$/, '').replace(/""/g, '"')
    return expandWindowsVariables(value, env)
  }
  return undefined
}

/**
 * 取出某个值的原始正文，并处理 .reg 的续行。
 *
 * reg export 会把长值按行折开，行尾是反斜杠：
 *   "Path"=hex(2):25,00,53,00,...
 *     00,25,00,...
 * 只取首行会把 PATH 截断，必须把续行拼回来。
 */
function findRawValue(text: string, name: string): string | undefined {
  const lines = text.split(/\r?\n/)
  const pattern = new RegExp(`^\\s*"${name}"=(.*)$`, 'i')
  for (let index = 0; index < lines.length; index += 1) {
    const match = pattern.exec(lines[index])
    if (!match) continue
    let body = match[1].trim()
    let cursor = index
    while (body.endsWith('\\') && cursor + 1 < lines.length) {
      body = body.slice(0, -1) + lines[cursor + 1].trim()
      cursor += 1
    }
    return body
  }
  return undefined
}

/** 展开 %VAR%；未定义的变量原样保留（与 Windows 行为一致）。 */
export function expandWindowsVariables(
  value: string,
  env: Readonly<Record<string, string>>,
): string {
  const lookup = new Map<string, string>()
  for (const [key, entry] of Object.entries(env)) lookup.set(key.toUpperCase(), entry)
  for (const [key, entry] of Object.entries(process.env)) {
    if (entry !== undefined && !lookup.has(key.toUpperCase())) lookup.set(key.toUpperCase(), entry)
  }
  return value.replace(
    /%([^%]+)%/g,
    (whole, name: string) => lookup.get(name.toUpperCase()) ?? whole,
  )
}
