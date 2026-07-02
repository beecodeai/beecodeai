/**
 * git 命令解析器 — 纯函数，不依赖 DB/SDK
 *
 * 提供：tokenizeCommand、splitShellCommands、commandBasename
 * 以及主分支名常量 MAIN_BRANCHES。
 *
 * 已知局限：
 * - 变量 $BRANCH（静态无法解析）→ 放行
 * - eval / curl API 等刻意绕过 → daemon hook 层硬限
 * - -f 组合短标志（如 -fu）不匹配
 */
// ============================================================================
// 常量
// ============================================================================

/** 主分支名列表（不含 dev，避免误伤特性分支） */
export const GIT_MAIN_BRANCHES: ReadonlySet<string> = new Set([
  'main',
  'master',
  'develop',
  'release',
  'releases',
  'prod',
  'production',
  'staging',
  'trunk',
  'live',
])

// ============================================================================
// 命令解析
// ============================================================================

/** 取命令 basename：/usr/bin/gh → gh，./bin/git → git */
export function commandBasename(cmd: string): string {
  const idx = cmd.lastIndexOf('/')
  return idx >= 0 ? cmd.slice(idx + 1) : cmd
}

/**
 * 将命令字符串 tokenize，保留引号语义：
 * - 空格/制表符作为分隔符
 * - 单/双引号内容整体作为一个 token 的值（去除引号本身）
 * - 空命令或纯空白返回空数组
 */
export function tokenizeCommand(cmd: string): string[] {
  const tokens: string[] = []
  let i = 0
  let current = ''

  while (i < cmd.length) {
    const ch = cmd[i]

    // 反斜杠转义：下一个字符按字面值处理（包括空格/制表符，不作为分隔符）
    if (ch === '\\') {
      if (i + 1 < cmd.length) {
        current += cmd[i + 1]
        i += 2
      } else {
        current += ch
        i++
      }
      continue
    }

    if (ch === ' ' || ch === '\t') {
      if (current) {
        tokens.push(current)
        current = ''
      }
      i++
      continue
    }

    if (ch === "'") {
      const end = cmd.indexOf("'", i + 1)
      if (end === -1) {
        current += cmd.slice(i)
        break
      }
      current += cmd.slice(i + 1, end)
      i = end + 1
      continue
    }

    if (ch === '"') {
      let j = i + 1
      while (j < cmd.length) {
        if (cmd[j] === '"' && cmd[j - 1] !== '\\') break
        j++
      }
      if (j >= cmd.length) {
        current += cmd.slice(i + 1)
        break
      }
      current += cmd.slice(i + 1, j)
      i = j + 1
      continue
    }

    current += ch
    i++
  }

  if (current) tokens.push(current)
  return tokens
}

/**
 * 按 shell 控制符拆分多命令，返回子命令列表。
 *
 * 控制符：&& || ; | & 换行
 * 在引号内的控制符不受影响（保留原样）。
 * $(...) / 反引号命令替换递归展开（能抓到嵌套危险命令）。
 */
export function splitShellCommands(command: string): string[] {
  const results: string[] = []
  let current = ''
  let i = 0

  while (i < command.length) {
    const ch = command[i]

    // 单引号 — 找闭合
    if (ch === "'") {
      const end = command.indexOf("'", i + 1)
      if (end === -1) {
        current += command.slice(i)
        break
      }
      current += command.slice(i, end + 1)
      i = end + 1
      continue
    }

    // 双引号 — 找闭合（尊重 \" 转义）
    if (ch === '"') {
      let j = i + 1
      while (j < command.length) {
        if (command[j] === '"' && command[j - 1] !== '\\') break
        j++
      }
      if (j >= command.length) {
        current += command.slice(i)
        break
      }
      current += command.slice(i, j + 1)
      i = j + 1
      continue
    }

    // $(...) 命令替换 — 递归展开
    if (ch === '$' && i + 1 < command.length && command[i + 1] === '(') {
      let depth = 1
      let j = i + 2
      while (j < command.length && depth > 0) {
        if (command[j] === '(') depth++
        else if (command[j] === ')') depth--
        j++
      }
      if (j <= command.length) {
        const inner = command.slice(i + 2, j - 1)
        results.push(...splitShellCommands(inner))
      }
      current += command.slice(i, j)
      i = j
      continue
    }

    // 反引号命令替换 — 递归展开
    if (ch === '`') {
      const end = command.indexOf('`', i + 1)
      if (end !== -1) {
        const inner = command.slice(i + 1, end)
        results.push(...splitShellCommands(inner))
        current += command.slice(i, end + 1)
        i = end + 1
        continue
      }
      current += ch
      i++
      continue
    }

    // && 分隔符
    if (command.slice(i, i + 2) === '&&') {
      if (current.trim()) results.push(current.trim())
      current = ''
      i += 2
      continue
    }

    // || 分隔符
    if (command.slice(i, i + 2) === '||') {
      if (current.trim()) results.push(current.trim())
      current = ''
      i += 2
      continue
    }

    // ; 分隔符
    if (ch === ';') {
      if (current.trim()) results.push(current.trim())
      current = ''
      i++
      continue
    }

    // 换行分隔符
    if (ch === '\n') {
      if (current.trim()) results.push(current.trim())
      current = ''
      i++
      continue
    }

    // | 分隔符（非 ||）
    if (ch === '|' && (i + 1 >= command.length || command[i + 1] !== '|')) {
      if (current.trim()) results.push(current.trim())
      current = ''
      i++
      continue
    }

    // & 分隔符（非 &&）
    if (ch === '&' && (i + 1 >= command.length || command[i + 1] !== '&')) {
      if (current.trim()) results.push(current.trim())
      current = ''
      i++
      continue
    }

    current += ch
    i++
  }

  if (current.trim()) results.push(current.trim())
  return results.filter((s) => s.length > 0)
}
