/**
 * 应用环境标识 — 由打包参数 `--deployment <代号>` 注入（见 deploy/build-app.mjs）。
 * 未注入时用 prod（客户端包代号不允许是本地运行时身份，见 scripts/deployment-code.mjs）。
 *
 * APP_ENV 只服务 APP 侧构建期行为（启动器名、iOS 保存位置）；Web 标题由 Server 运行期注入，
 * localStorage 键已统一、不再带代号后缀。
 */
declare const __BEECODEAI_APP_ENV__: string | undefined
export const APP_ENV: string =
  typeof __BEECODEAI_APP_ENV__ !== 'undefined' ? __BEECODEAI_APP_ENV__ : 'prod'

/** 产品显示名：null/prod 无后缀；其余为艺爪编程<代号大写>。 */
export function deploymentDisplayName(deployment: string | null): string {
  if (deployment === null || deployment === 'prod') return '艺爪编程'
  return `艺爪编程${deployment.toUpperCase()}`
}

/** 主机版显示名：prod 无后缀；其余为艺爪编程主机<代号大写>。 */
export function hostDisplayName(deployment: string | null): string {
  if (deployment === null || deployment === 'prod') return '艺爪编程主机'
  return `艺爪编程主机${deployment.toUpperCase()}`
}

/** 站点根地址：prod/qa 有云端，其它代号默认不连云端。 */
export function siteOrigin(deployment: string): string {
  if (deployment === 'prod') return 'https://code.ezboti.com'
  if (deployment === 'qa') return 'https://code-qa.ezboti.com'
  return ''
}
