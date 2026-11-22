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
 * 可以通过 daemon/computer/enroll 换取/轮换电脑令牌，等于发放电脑控制凭证。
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
  // 代码库编辑页挂载即读：只读账号打开编辑页会先请求，不放行会「什么都没点就先弹只读提示」。
  'repo/pushMirrorGet',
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
  // 电脑详情页挂载即读：只读账号打开在线电脑的详情页会先请求这两个，同上。
  'computer/giteaStatus',
  'computer/gitKeyStatus',
  'credential/list',
  'credential/get',
  'programToken/list',
  'credential/usage',
  'usage/generate',
  'usage/ccusageStatus',
  'codebuddy/authStatus',
] as const satisfies readonly ServerMethod[]

const HUMAN_ALLOWED: ReadonlySet<string> = new Set(READ_ONLY_ALLOWED_METHODS)

/**
 * 只读账号名下电脑仍可调用的状态接口。其余 Agent/Computer 业务 RPC 一律拒绝。
 *
 * 这是电脑/Agent 侧的 fail-closed：新增接口默认落拒绝，只有显式列在这里的状态上报
 * 才放行。心跳与版本上报用于维持在线状态，cleanupCandidates 只回传可清理的 taskId。
 */
const COMPUTER_ALLOWED: ReadonlySet<string> = new Set([
  'daemon/computer/info',
  'daemon/computer/heartbeat',
  'daemon/desktop/sync',
  'daemon/task/cleanupCandidates',
])

/**
 * 人类只读账号与只读 owner 名下 Agent/Computer 的唯一判定点。
 *
 * 放在 Router.dispatch（所有 RPC 的唯一入口）、附件上传旁路（http-bridge）和两个二进制
 * 读取旁路（app-builder，Computer 令牌分支）调用；不散落到各 handler。只读身份由
 * authenticateHumanToken / authenticateComputerToken 每请求从 DB 读取，改属性立即生效。
 */
export function assertActorNotReadOnly(ctx: HandlerCtx, method: string): void {
  // 两个 principal 理论上不会同时出现；分别判定，避免新增路径时漏掉任一侧。
  if (ctx.humanPrincipal?.isReadOnly && !HUMAN_ALLOWED.has(method)) {
    throw new RpcError(
      'ReadOnlyAccount',
      '只读演示账号，不能修改',
      ctx.deps.readOnlyQrUrl ? { qrImageUrl: ctx.deps.readOnlyQrUrl } : undefined,
      403,
    )
  }
  if (ctx.computerPrincipal?.ownerIsReadOnly && !COMPUTER_ALLOWED.has(method)) {
    throw new RpcError(
      'ReadOnlyAccount',
      '只读账号名下的智能体和电脑不能执行此操作',
      undefined,
      403,
    )
  }
}
