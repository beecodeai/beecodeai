/**
 * 让 Claude / CodeBuddy 读到 `~/.agents/skills`（技能主目录）。
 *
 * 10 个引擎里 8 个原生读主目录；Claude 与 CodeBuddy 不读，用各自公开的“额外目录”机制接入：
 * - Claude：我们自己的桥接目录，里面 `.claude/skills -> <home>/.agents/skills`，
 *   通过 SDK `additionalDirectories`（等价 `--add-dir`）传进去；
 * - CodeBuddy：`CODEBUDDY_SESSION_SKILL_DIRS` 参数（path.delimiter 分隔）追加主目录。
 *
 * 两个引擎自己的配置目录都不写：桥接目录放在 daemon 数据目录下，
 * CodeBuddy 只用进程环境变量。技能增删因为是指向主目录的软链而实时生效。
 *
 * 技能是辅助资产：任何失败只记日志，不阻断会话启动。
 */
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { getBeecodeaiDir } from '../env-config'
import { resolveHomeDir } from './home-dir'

/** 主技能目录：`<home>/.agents/skills`；home 取不到或目录不存在时返回 null。 */
function skillMasterDir(environment: Readonly<Record<string, string>>): string | null {
  const home = resolveHomeDir(environment)
  if (!home) return null
  const master = join(home, '.agents', 'skills')
  return existsSync(master) ? master : null
}

/**
 * Claude 桥接目录；主技能目录不存在时返回 null。
 *
 * 目录形态：`<daemon data>/runtime/claude-skills/.claude/skills -> <home>/.agents/skills`。
 * Windows 用目录 junction（不需要管理员权限），其它平台用目录软链。
 */
export function claudeSkillBridgeDir(
  environment: Readonly<Record<string, string>>,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const master = skillMasterDir(environment)
  if (!master) return null
  const bridge = join(getBeecodeaiDir(), 'runtime', 'claude-skills')
  try {
    return ensureDirectoryLink(join(bridge, '.claude', 'skills'), master, platform) ? bridge : null
  } catch (error) {
    console.warn('[agent-skill-dirs] Claude 技能桥接目录准备失败，跳过:', error)
    return null
  }
}

/**
 * CodeBuddy 会话技能根；主技能目录不存在时返回 undefined。
 *
 * 追加到用户已有的 `CODEBUDDY_SESSION_SKILL_DIRS` 后面（去重），不覆盖登录环境里的配置。
 * 该变量是 CodeBuddy CLI 的技能根参数，作用域为 user，技能名保持原名。
 */
export function codebuddySessionSkillDirs(
  environment: Readonly<Record<string, string>>,
): string | undefined {
  const master = skillMasterDir(environment)
  if (!master) return undefined
  const existing = environment.CODEBUDDY_SESSION_SKILL_DIRS?.trim()
  const dirs = existing
    ? existing
        .split(delimiter)
        .map((value) => value.trim())
        .filter(Boolean)
    : []
  if (!dirs.includes(master)) dirs.push(master)
  return dirs.join(delimiter)
}

/**
 * 保证 `linkPath` 是指向 `target` 的目录软链；已正确则 no-op，指向别处则原子重定向。
 * 返回 false 表示目标位置是真实目录（不是我们建的），按“不覆盖用户数据”跳过。
 */
function ensureDirectoryLink(linkPath: string, target: string, platform: NodeJS.Platform): boolean {
  mkdirSync(dirname(linkPath), { recursive: true })
  let existing: ReturnType<typeof lstatSync> | undefined
  try {
    existing = lstatSync(linkPath)
  } catch {
    existing = undefined
  }
  if (existing) {
    if (!existing.isSymbolicLink()) {
      // 真实目录不是我们建的：不动它，避免覆盖用户数据。
      console.warn('[agent-skill-dirs] 目标已存在且不是软链，跳过:', linkPath)
      return false
    }
    if (sameLinkTarget(readlinkSync(linkPath), target, platform)) return true
    // 指向别处：先删链接再重建，避免 rename 覆盖失败（Windows junction 尤其如此）。
    rmSync(linkPath, { force: true })
  }
  const temporary = `${linkPath}.${process.pid}.${randomUUID()}.tmp`
  try {
    symlinkSync(target, temporary, platform === 'win32' ? 'junction' : 'dir')
    renameSync(temporary, linkPath)
  } catch (error) {
    try {
      rmSync(temporary, { force: true })
    } catch {
      // best effort
    }
    throw error
  }
  return true
}

/** Windows junction 的 readlink 会带 \\?\ 前缀且大小写不敏感，比较前统一归一化。 */
function sameLinkTarget(actual: string, expected: string, platform: NodeJS.Platform): boolean {
  const normalize = (value: string): string => {
    const stripped = platform === 'win32' ? value.replace(/^\\\\\?\\/, '') : value
    return platform === 'win32' ? resolve(stripped).toLowerCase() : resolve(stripped)
  }
  return normalize(actual) === normalize(expected)
}
