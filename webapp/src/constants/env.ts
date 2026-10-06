/**
 * 应用环境标识 — 由打包参数 `--deployment <代号>` 注入（见 deploy/build-app.mjs）。
 * 未注入时用 dev（本地安全默认）。
 *
 * APP_ENV 只服务 APP 侧构建期行为（启动器名、iOS 保存位置）；Web 标题由 Server 运行期注入，
 * localStorage 键已统一、不再带代号后缀。
 */
declare const __BEECODEAI_APP_ENV__: string | undefined
export const APP_ENV: string =
  typeof __BEECODEAI_APP_ENV__ !== 'undefined' ? __BEECODEAI_APP_ENV__ : 'dev'

/** 产品显示名：null/prod 无后缀；dev 为开发版；其余为艺爪编程<代号大写>。 */
export function deploymentDisplayName(deployment: string | null): string {
  if (deployment === null || deployment === 'prod') return '艺爪编程'
  if (deployment === 'dev') return '艺爪编程开发版'
  return `艺爪编程${deployment.toUpperCase()}`
}
