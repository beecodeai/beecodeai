/**
 * 桌面产品显示名：与 webapp/src/constants/env.ts 的 deploymentDisplayName 同规则。
 * 顶层模块之间不共享代码；构建期在这里落一次，运行时窗口/托盘直接读 Tauri productName。
 */
export function deploymentDisplayName(deployment) {
  if (!deployment || deployment === 'prod') return '艺爪编程'
  if (deployment === 'dev') return '艺爪编程开发版'
  return `艺爪编程${deployment.toUpperCase()}`
}
