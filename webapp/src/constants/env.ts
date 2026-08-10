/**
 * 应用环境标识 — 切版本改这一个值。
 *
 * daemon 端 DEPLOY_ENV 和 APP_ENV 保持一致，
 * 确保客户端和服务端配套隔离。
 */
export const APP_ENV: string = 'v6'
