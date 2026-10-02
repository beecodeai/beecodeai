/**
 * SEC-01 的敏感列登记表：一张表同时定义「哪些列要静态加密」与它们的列级 AAD。
 *
 * AAD 是 `"<table>:<column>"`（物理表名:物理列名），在插入前即已知，因此不需要行 id、
 * 不需要"先插占位再回填"的两段写。读写点统一用 `SECRET_AAD` 里的常量，避免手写字面量漂移。
 */
export const SECRET_AAD = {
  credentialsEnvText: 'credentials:envText',
  credentialFilesContent: 'credentialFiles:content',
  modelProvidersApiKey: 'modelProviders:apiKey',
  serverConfigsValue: 'serverConfigs:value',
  computersComputerToken: 'computers:computerToken',
  computersEnrollmentCode: 'computers:enrollmentCode',
} as const

export type SecretAad = (typeof SECRET_AAD)[keyof typeof SECRET_AAD]

export type SecretColumn = {
  /** 物理表名。 */
  readonly table: string
  /** 物理列名。 */
  readonly column: string
  /** 主键列名（keyset 分页与 CAS 定位用）。 */
  readonly primaryKey: string
  /** 主键是否为自增整数（serverConfigs 的 key 是 varchar）。 */
  readonly numericKey: boolean
  /** 列级 AAD。 */
  readonly aad: string
}

export const SECRET_COLUMNS: readonly SecretColumn[] = [
  {
    table: 'credentials',
    column: 'envText',
    primaryKey: 'id',
    numericKey: true,
    aad: SECRET_AAD.credentialsEnvText,
  },
  {
    table: 'credentialFiles',
    column: 'content',
    primaryKey: 'id',
    numericKey: true,
    aad: SECRET_AAD.credentialFilesContent,
  },
  {
    table: 'modelProviders',
    column: 'apiKey',
    primaryKey: 'id',
    numericKey: true,
    aad: SECRET_AAD.modelProvidersApiKey,
  },
  {
    table: 'serverConfigs',
    column: 'value',
    primaryKey: 'key',
    numericKey: false,
    aad: SECRET_AAD.serverConfigsValue,
  },
  {
    table: 'computers',
    column: 'computerToken',
    primaryKey: 'id',
    numericKey: true,
    aad: SECRET_AAD.computersComputerToken,
  },
  {
    table: 'computers',
    column: 'enrollmentCode',
    primaryKey: 'id',
    numericKey: true,
    aad: SECRET_AAD.computersEnrollmentCode,
  },
]
