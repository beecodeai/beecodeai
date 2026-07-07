/**
 * git-command-parser PBT — 用 fast-check 验证命令解析的属性
 *
 * 被测代码：daemon/src/services/git-command-parser.ts
 *
 * 属性：
 * 1. 简单命令 token 化 = split(' ') (Oracle)
 * 2. commandBasename 返回最后一个 / 之后的部分
 * 3. 无分隔符命令 unsplit 返回单元素
 * 4. 任意输入不抛异常
 * 5. 引号内容完整保留
 * 6. 反斜杠转义空格不分割
 */
import fc from 'fast-check'
import { describe, it } from 'vitest'
import {
  commandBasename,
  splitShellCommands,
  tokenizeCommand,
} from '../../src/services/git-command-parser'

// ─── arbitraries ───────────────────────────────────────────────────────

const ALPHANUM = fc.string({ minLength: 1, maxLength: 10 }).filter((s) => /^[a-zA-Z0-9]+$/.test(s))
const ALPHANUM_SPACE = fc
  .string({ minLength: 1, maxLength: 10 })
  .filter((s) => /^[a-zA-Z0-9 ]+$/.test(s))

/** 简单命令行（字母数字 + 空格） */
const simpleCmdArb = fc.array(ALPHANUM, { minLength: 0, maxLength: 5 }).map((w) => w.join(' '))
const anyStrArb = fc.string()

// ─── 测试 ──────────────────────────────────────────────────────────────

describe('git-command-parser — PBT', () => {
  // 属性 1: 简单命令 token 化 = 空格 split
  it('简单命令的 tokenize 等于空格 split', () => {
    fc.assert(
      fc.property(simpleCmdArb, (cmd) => {
        const tokens = tokenizeCommand(cmd)
        const expected = cmd === '' ? [] : cmd.split(' ')
        return tokens.length === expected.length && tokens.every((t, i) => t === expected[i])
      }),
      { numRuns: 500 },
    )
  })

  // 属性 2: basename = 最后一个 / 之后
  it('commandBasename 返回最后一个 / 之后的部分', () => {
    fc.assert(
      fc.property(fc.array(ALPHANUM, { minLength: 1, maxLength: 5 }), ALPHANUM, (dirs, name) => {
        const path = dirs.join('/') + '/' + name
        return commandBasename(path) === name
      }),
      { numRuns: 500 },
    )
  })

  // 属性 3: 无 / → basename = 原值
  it('无 / 的命令 basename 返回原值', () => {
    fc.assert(
      fc.property(ALPHANUM, (cmd) => commandBasename(cmd) === cmd),
      { numRuns: 500 },
    )
  })

  // 属性 4: 无控制符命令 unsplit 返回单元素
  it('无 shell 控制符的命令 unsplit 返回单元素', () => {
    fc.assert(
      fc.property(
        fc.array(ALPHANUM, { minLength: 1, maxLength: 5 }).map((w) => w.join(' ')),
        (cmd) => {
          const result = splitShellCommands(cmd)
          return result.length === 1 && result[0] === cmd
        },
      ),
      { numRuns: 500 },
    )
  })

  // 属性 5: 单引号内空格不分割
  it('单引号内容不被空格分割', () => {
    fc.assert(
      fc.property(
        ALPHANUM_SPACE.filter((s) => !s.includes("'")),
        ALPHANUM,
        (quotedText, prefix) => {
          const cmd = `${prefix} '${quotedText}'`
          const tokens = tokenizeCommand(cmd)
          return tokens.includes(quotedText)
        },
      ),
      { numRuns: 500 },
    )
  })

  // 属性 6: 双引号内空格不分割
  it('双引号内容不被空格分割', () => {
    fc.assert(
      fc.property(
        ALPHANUM_SPACE.filter((s) => !s.includes('"')),
        ALPHANUM,
        (quotedText, prefix) => {
          const cmd = `${prefix} "${quotedText}"`
          const tokens = tokenizeCommand(cmd)
          return tokens.includes(quotedText)
        },
      ),
      { numRuns: 500 },
    )
  })

  // 属性 7-8: 任意输入不抛异常
  it('tokenizeCommand 对任意输入不抛异常', () => {
    fc.assert(
      fc.property(anyStrArb, (cmd) => {
        try {
          tokenizeCommand(cmd)
          return true
        } catch {
          return false
        }
      }),
      { numRuns: 2000 },
    )
  })

  it('splitShellCommands 对任意输入不抛异常', () => {
    fc.assert(
      fc.property(anyStrArb, (cmd) => {
        try {
          splitShellCommands(cmd)
          return true
        } catch {
          return false
        }
      }),
      { numRuns: 2000 },
    )
  })

  // 属性 9: 反斜杠转义空格不产生新 token
  it('反斜杠转义空格不被分割', () => {
    fc.assert(
      fc.property(ALPHANUM, ALPHANUM, (w1, w2) => {
        const cmd = `${w1}\\ ${w2}`
        const tokens = tokenizeCommand(cmd)
        return tokens.length === 1 && tokens[0] === `${w1} ${w2}`
      }),
      { numRuns: 500 },
    )
  })
})

// ─── Adversarial bug-finding tests ──────────────────────────────────────

describe('git-command-parser — adversarial PBT', () => {
  // BUG: $((...)) 算术表达式被误认为 $(...) 命令替换
  it('$((...)) 算术表达式不应被 splitShellCommands 拆分', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 10 }).filter((s) => /^[a-zA-Z0-9]+$/.test(s)),
        fc.string({ minLength: 1, maxLength: 10 }).filter((s) => /^[a-zA-Z0-9 +*/-]+$/.test(s)),
        (prefix, expr) => {
          const cmd = `${prefix} $(( ${expr} ))`
          const result = splitShellCommands(cmd)
          // $((...)) 是算术表达式，不是命令替换，不应被拆分
          // BUG: 当前实现把它当成 $(...) 处理
          return result.length === 1
        },
      ),
      { numRuns: 500 },
    )
  })

  // BUG: tokenizeCommand unclosed single-quote 可能吞掉后续内容
  it('unclosed 单引号不抛异常', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 20 }).filter((s) => !s.includes("'")),
        (text) => {
          const cmd = `${text}'`
          try {
            tokenizeCommand(cmd)
            return true
          } catch {
            return false
          }
        },
      ),
      { numRuns: 500 },
    )
  })
})
