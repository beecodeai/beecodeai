/**
 * 用户主目录解析（daemon 唯一来源）。
 *
 * HOME 优先；Windows 下 HOME 常缺失，按 USERPROFILE / HOMEDRIVE+HOMEPATH 回退，
 * 最后退回 os.homedir()。引擎配置目录、技能目录、git 密钥都从这一处取 home，
 * 不各自再写一套回退。
 */
import { homedir } from 'node:os'

export function resolveHomeDir(environment: Readonly<Record<string, string>>): string | null {
  const home = environment.HOME?.trim()
  if (home) return home
  const userProfile = environment.USERPROFILE?.trim()
  if (userProfile) return userProfile
  const drive = environment.HOMEDRIVE?.trim()
  const path = environment.HOMEPATH?.trim()
  if (drive && path) return drive + path
  return homedir() || null
}
