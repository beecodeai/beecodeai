import type { SERVER_METHODS } from './methods.js'
import { type HandlerCtx, RpcError } from './rpc.js'

type ServerMethod = (typeof SERVER_METHODS)[number]

/**
 * 只读演示账号能调用的方法：只列浏览真的会调用到的读接口。
 *
 * 判定是 fail-closed：不在这份清单里的方法一律拒绝。新增写接口不需要动这里，
 * 新增读接口需要补一行，否则只读账号在那条路径上会看到只读弹窗；验收用「只读账号
 * 遍历所有可达页面、全程无弹窗」兜住（提案 §7）。
 *
 * 两个刻意放行的「写」：
 * - task/markReadThrough：打开任务自动标已读，只改自己的阅读标记；
 * - usage/generate：打开性能页自动生成用量报告，不落业务状态。
 * 不放行它们会让正常浏览就弹窗，违背「界面与普通账号一致」。
 *
 * 不要放行 computer/installConfig：它会签发/续期注册码，安装命令内嵌的注册码
 * 可以换回既有 computerToken（daemon/computer/enroll），等于发放电脑控制凭证。
 */
const READ_ONLY_ALLOWED_METHODS = [
  'auth/me',
  'auth/logout',
  'server/health',
  'user/list',
  'user/listAccountActions',
  'agent/list',
  'agent/get',
  'agent/modelOptions',
  'repo/list',
  'repo/get',
  'task/list',
  'task/get',
  'task/getEvents',
  'task/search',
  'task/getCredentials',
  'task/markReadThrough',
  'session/list',
  'session/get',
  'session/messages',
  'session/status',
  'session/contextUsage',
  'session/runtimeInfo',
  'session/gitStatus',
  'pullRequest/list',
  'pullRequest/view',
  'pullRequest/listComputers',
  'pullRequest/resolveLinks',
  'attachment/get',
  'file/getMetadata',
  'file/createAccessUrl',
  'team/list',
  'team/get',
  'memory/list',
  'memory/get',
  'modelPerformance/list',
  'modelPerformance/summary',
  'modelProvider/list',
  'modelProvider/get',
  'computer/list',
  'computer/get',
  'computer/status',
  'computer/resource',
  'computer/runtimeInfo',
  'computer/skillList',
  'computer/skillRead',
  'credential/list',
  'credential/get',
  'credential/usage',
  'usage/generate',
  'usage/ccusageStatus',
  'codebuddy/authStatus',
] as const satisfies readonly ServerMethod[]

const ALLOWED: ReadonlySet<string> = new Set(READ_ONLY_ALLOWED_METHODS)

/**
 * 只读演示账号的唯一写判定点。
 *
 * 放在 Router.dispatch（所有人类 RPC 的唯一入口）和附件上传旁路（http-bridge，绕过
 * Router 的那一条）两处调用；不散落到各 handler。只读身份由 authenticateHumanToken
 * 每请求从 DB 读取，改属性立即生效。
 */
export function assertHumanWritable(ctx: HandlerCtx, method: string): void {
  if (!ctx.humanPrincipal?.isReadOnly) return
  if (ALLOWED.has(method)) return
  throw new RpcError(
    'ReadOnlyAccount',
    '只读演示账号，不能修改',
    ctx.deps.readOnlyQrUrl ? { qrImageUrl: ctx.deps.readOnlyQrUrl } : undefined,
    403,
  )
}
