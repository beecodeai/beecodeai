import type { ServerOrm } from './db/database.js'
import type { SecretBox } from './secret-box.js'
import {
  readServerConfigRows,
  resolveServerConfigValue,
  SERVER_CONFIG_KEYS,
  type ServerConfigRows,
} from './server-config.js'

/**
 * Gitea 连接配置的唯一读取点。
 *
 * 键集合与判据只有这一份：OIDC provider（redirect_uri 白名单）与「连接测试」都从这里读，
 * 避免两处各写一套「哪些键算已配置 / 地址怎么归一化」，迟早漂移。
 */

export const GITEA_URL_KEY = 'BEECODEAI_SERVER_GITEA_URL'
export const GITEA_SERVICE_TOKEN_KEY = 'BEECODEAI_SERVER_GITEA_SERVICE_TOKEN'
export const GITEA_SSO_SOURCE_NAME_KEY = 'BEECODEAI_SERVER_GITEA_SSO_SOURCE_NAME'
export const OIDC_CLIENT_ID_KEY = 'BEECODEAI_SERVER_OIDC_CLIENT_ID'
export const OIDC_CLIENT_SECRET_KEY = 'BEECODEAI_SERVER_OIDC_CLIENT_SECRET'

/** 设备凭据 RPC 只需要这 2 键（不耦合 OIDC client id/secret）。 */
export const GITEA_DEVICE_CONNECTION_KEYS = [GITEA_URL_KEY, GITEA_SERVICE_TOKEN_KEY] as const

/** 连接测试要求齐全的 5 键，顺序与「Git 配置」页字段一致。 */
export const GITEA_CONNECTION_KEYS = [
  GITEA_URL_KEY,
  GITEA_SERVICE_TOKEN_KEY,
  GITEA_SSO_SOURCE_NAME_KEY,
  OIDC_CLIENT_ID_KEY,
  OIDC_CLIENT_SECRET_KEY,
] as const

export type GiteaConfigValues = {
  giteaUrl: string
  serviceToken: string
  sourceName: string
  clientId: string
  clientSecret: string
}

export type GiteaConfigRead = {
  values: GiteaConfigValues
  /** 生效值为空的键，按注册表 label 回传（面向用户，不用 env key）。 */
  missing: string[]
}

const LABEL_BY_KEY = new Map(
  SERVER_CONFIG_KEYS.map((definition) => [definition.key, definition.label]),
)

/**
 * 去掉首尾空白与尾部斜杠；不改主机大小写、不重排端口。
 *
 * redirect_uri 必须与 Gitea 自己按 ROOT_URL 算出的回调逐字一致，所以这里不做 URL 归一化
 * （不用 url.origin/href，避免默认端口被吃掉导致白名单匹配不上）。
 */
export function normalizeGiteaBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '')
}

/** 合法返回 null，否则返回一句可直接展示的中文原因。 */
export function validateGiteaBaseUrl(raw: string): string | null {
  const value = normalizeGiteaBaseUrl(raw)
  if (!value) return 'Gitea 地址不能为空'
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return 'Gitea 地址格式不正确，需形如 http://主机:端口'
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return 'Gitea 地址必须以 http:// 或 https:// 开头'
  if (url.username || url.password) return 'Gitea 地址不能包含用户名或密码'
  if (url.search || url.hash) return 'Gitea 地址不能包含查询参数或片段'
  if (url.pathname !== '/' && url.pathname !== '')
    return 'Gitea 地址不能包含子路径，只填到域名和端口'
  return null
}

/** 读 5 键生效值 + 缺失键 label（数据库 > 环境变量 > 默认）。 */
export async function readGiteaConfig(orm: ServerOrm, box: SecretBox): Promise<GiteaConfigRead> {
  const rows = await readServerConfigRows(orm, box)
  return readGiteaConfigFromRows(rows)
}

export function readGiteaConfigFromRows(rows: ServerConfigRows): GiteaConfigRead {
  const read = (key: string) => resolveServerConfigValue(key, rows, process.env).value.trim()
  const values: GiteaConfigValues = {
    giteaUrl: read(GITEA_URL_KEY),
    serviceToken: read(GITEA_SERVICE_TOKEN_KEY),
    sourceName: read(GITEA_SSO_SOURCE_NAME_KEY),
    clientId: read(OIDC_CLIENT_ID_KEY),
    clientSecret: read(OIDC_CLIENT_SECRET_KEY),
  }
  const missing = GITEA_CONNECTION_KEYS.filter((key) => read(key) === '').map(
    (key) => LABEL_BY_KEY.get(key) ?? key,
  )
  return { values, missing }
}

export type GiteaDeviceConnectionConfig = {
  giteaUrl: string
  serviceToken: string
  /** 生效值为空的键，按注册表 label 回传。 */
  missing: string[]
}

/** 设备凭据 RPC 的 2 键读取（唯一读取点，与 5 键连接测试分开）。 */
export async function readGiteaDeviceConnectionConfig(
  orm: ServerOrm,
  box: SecretBox,
): Promise<GiteaDeviceConnectionConfig> {
  const rows = await readServerConfigRows(orm, box)
  const read = (key: string) => resolveServerConfigValue(key, rows, process.env).value.trim()
  return {
    giteaUrl: read(GITEA_URL_KEY),
    serviceToken: read(GITEA_SERVICE_TOKEN_KEY),
    missing: GITEA_DEVICE_CONNECTION_KEYS.filter((key) => read(key) === '').map(
      (key) => LABEL_BY_KEY.get(key) ?? key,
    ),
  }
}

/**
 * 归属组织：部署级只读配置，只从环境变量读，不进 server-config 表单。
 * 未设置时用默认组织，零配置部署也能直接建内置代码库。
 */
export const GITEA_ORG_KEY = 'BEECODEAI_SERVER_GITEA_ORG'
export const DEFAULT_GITEA_ORG = 'beecodeai'

export type GiteaOrgConfigRead = {
  orgName: string
  giteaUrl: string
  serviceToken: string
  /** 面向用户的缺项 label，顺序：Gitea 地址 / 服务令牌。 */
  missing: string[]
}

/**
 * 组织配置读取（纯函数，便于断言"组织只认环境变量"）。
 *
 * 地址与令牌仍走注册表（数据库 > 环境变量 > 默认），与连接测试同一真源；
 * 组织名故意绕过注册表：它不允许在界面改，改了会让已有代码库的 Gitea 路径全部对不上。
 * 未配置环境变量时取默认值，不要求部署手工填写。
 */
export function readGiteaOrgConfigFromRows(
  rows: ServerConfigRows,
  env: NodeJS.ProcessEnv,
): GiteaOrgConfigRead {
  const read = (key: string) => resolveServerConfigValue(key, rows, env).value.trim()
  const orgName = (env[GITEA_ORG_KEY] ?? '').trim() || DEFAULT_GITEA_ORG
  const giteaUrl = read(GITEA_URL_KEY)
  const serviceToken = read(GITEA_SERVICE_TOKEN_KEY)
  const missing: string[] = []
  if (giteaUrl === '') missing.push(LABEL_BY_KEY.get(GITEA_URL_KEY) ?? GITEA_URL_KEY)
  if (serviceToken === '')
    missing.push(LABEL_BY_KEY.get(GITEA_SERVICE_TOKEN_KEY) ?? GITEA_SERVICE_TOKEN_KEY)
  return { orgName, giteaUrl, serviceToken, missing }
}

export async function readGiteaOrgConfig(
  orm: ServerOrm,
  box: SecretBox,
): Promise<GiteaOrgConfigRead> {
  const rows = await readServerConfigRows(orm, box)
  return readGiteaOrgConfigFromRows(rows, process.env)
}

/**
 * Gitea 同步是否可工作：地址与服务令牌齐全、且地址合法。
 *
 * 全库唯一判据：worker 是否处理 outbox、health 的 `giteaEnabled`、`gitea/syncStatus`
 * 都用它；地址只填一半（少了令牌或 URL 非法）一律按「未配置」处理，避免进入
 * 「登记 → converge 失败 → 退避重试」的循环。
 */
export function isGiteaConfigured(config: GiteaOrgConfigRead): boolean {
  return config.missing.length === 0 && validateGiteaBaseUrl(config.giteaUrl) === null
}
