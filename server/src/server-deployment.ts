/**
 * Server 运行期部署代号。
 *
 * 由部署脚本注入 BEECODEAI_SERVER_DEPLOYMENT（如 v6 / v7 / prod），只用于 Server 自身展示：
 * health.deployment、Web <title>、daemon 安装命令。未设置时为 null，不猜默认值。
 */
export function readServerDeployment(
  value: string | undefined = process.env.BEECODEAI_SERVER_DEPLOYMENT,
): string | null {
  const deployment = value?.trim()
  return deployment ? deployment : null
}

/** 显示名规则：prod 无后缀；其余为 艺爪编程<代号大写>；未设置回落 艺爪编程。 */
export function deploymentDisplayTitle(deployment: string | null): string {
  return deployment === null || deployment === 'prod'
    ? '艺爪编程'
    : `艺爪编程${deployment.toUpperCase()}`
}

/**
 * 把静态 index.html 里的 <title> 换成运行期标题。标题为默认值、或页面没有 <title> 时
 * 原样返回。部署代号已由 [a-z0-9-] 约束，大写后不会引入 HTML 特殊字符。
 */
export function injectWebTitle(html: string, title: string): string {
  if (title === '艺爪编程') return html
  return html.replace(/<title>.*?<\/title>/i, `<title>${title}</title>`)
}
