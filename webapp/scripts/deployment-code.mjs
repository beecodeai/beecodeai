/**
 * 客户端包代号校验（webapp 模块内）。
 *
 * 只拒 dev：它是「本地跑源码」的身份（数据根在仓库 data/），不能当客户端包代号。
 * 规则与 deploy/deployment-code.mjs 一致；顶层模块之间不共享代码，两边各自守自己的入口。
 */
const RESERVED_CLIENT_DEPLOYMENTS = new Set(['dev'])

export function assertClientDeploymentCode(code) {
  if (RESERVED_CLIENT_DEPLOYMENTS.has(code)) {
    throw new Error(
      `部署代号 "${code}" 是本地运行时身份，不能用作客户端包代号；请改用其他代号，例如 acceptance、t<任务编号>`,
    )
  }
  return code
}
