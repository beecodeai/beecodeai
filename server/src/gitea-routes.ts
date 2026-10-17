import type { Register } from './business-shared.js'
import { normalizeGiteaBaseUrl, readGiteaConfig, validateGiteaBaseUrl } from './gitea-config.js'
import { GiteaProbeError, testGiteaConnection } from './gitea-connection.js'
import { RpcError, type RpcHandler } from './rpc.js'

/**
 * 「Git 配置」页的连接测试：读已保存配置，探测 Gitea。
 *
 * 失败浮出：不返回 {ok:false} 的 200 响应，直接抛 RpcError，和全局 errorText/诊断链一致。
 * 仅超管（route-audience = superadmin）；纯读，不改变任何状态。
 */
const testConnection: RpcHandler = async (ctx) => {
  const { values, missing } = await readGiteaConfig(ctx.deps.db.orm, ctx.deps.secretBox)
  if (missing.length > 0)
    throw new RpcError(
      'gitea_config_incomplete',
      'Git 配置不完整：请填写' + missing.map((label) => '「' + label + '」').join(''),
    )
  const issue = validateGiteaBaseUrl(values.giteaUrl)
  if (issue) throw new RpcError('gitea_config_incomplete', issue)
  try {
    return await testGiteaConnection(normalizeGiteaBaseUrl(values.giteaUrl), values.serviceToken)
  } catch (error) {
    if (error instanceof GiteaProbeError) throw new RpcError(error.code, error.message)
    throw error
  }
}

export function registerGiteaRoutes(register: Register): void {
  register('gitea/testConnection', testConnection)
}
