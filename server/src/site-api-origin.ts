// 构建期注入的站点 origin（prod/qa 或验收包显式覆盖）；开发/自建构建为空串。
declare const __BEECODEAI_SITE_API_ORIGIN__: string | undefined

export const SITE_API_ORIGIN =
  typeof __BEECODEAI_SITE_API_ORIGIN__ === 'undefined' ? '' : __BEECODEAI_SITE_API_ORIGIN__

/**
 * 报告构建（站点 origin 非空）必须由安装脚本/APP 注入 serverId。
 *
 * 云端上报是可选的，但一旦这份产物会往站点上报，缺 ID 就是部署 bug：静默丢数据比启动失败更难发现。
 */
export function assertReportBuildServerId(origin: string, serverId: string | null): void {
  if (origin === '' || serverId !== null) return
  throw new Error(
    '缺少 BEECODEAI_SERVER_ID，服务无法启动：请用安装脚本/APP 重新安装，或补上该环境变量',
  )
}
