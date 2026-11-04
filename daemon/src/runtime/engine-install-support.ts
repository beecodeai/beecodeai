/**
 * 引擎安装的平台闸门（44613）：手机服务端版只预装 Pi。
 *
 * 单独成模块是为了可测：handler 直接读 process.platform 时，Android 分支在主流程用例里走不到；
 * 而 handler 所在的 runtime.ts 依赖一堆 SDK，测试还得跟着 mock。
 */
import { RpcError } from '../rpc'

export function assertEngineInstallSupported(
  runtimeType: string,
  platform: NodeJS.Platform = process.platform,
): void {
  // pi 是手机自带引擎，放行；其它引擎在 Android 上装不了也跑不起来。
  if (platform !== 'android' || runtimeType === 'pi') return
  throw new RpcError('InvalidParams', '手机服务端版仅支持 Pi，不支持安装其它引擎')
}
