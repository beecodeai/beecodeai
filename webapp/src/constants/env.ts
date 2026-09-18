/**
 * 应用环境标识 — 由打包参数 `--deployment <代号>` 注入（见 deploy/build-app.mjs）。
 * 未注入时用 dev（本地安全默认）。
 */
declare const __BEECODEAI_APP_ENV__: string | undefined
export const APP_ENV: string =
  typeof __BEECODEAI_APP_ENV__ !== 'undefined' ? __BEECODEAI_APP_ENV__ : 'dev'
