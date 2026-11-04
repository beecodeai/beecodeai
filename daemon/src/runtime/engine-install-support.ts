/**
 * 引擎安装的平台闸门（44613）：手机服务端版只预装 Pi。
 *
 * 单独成模块是为了可测：handler 直接读 process.platform 时，Android 分支在主流程用例里走不到；
 * 而 handler 所在的 runtime.ts 依赖一堆 SDK，测试还得跟着 mock。
 */
import { RpcError } from '../rpc'

/**
 * 能否单独安装/升级引擎（决定界面是否出现安装/升级动作）。
 *
 * 与"能不能跑"分开：手机服务端版引擎随 APK 更新（npm 装到 ~/.local/bin，daemon PATH 里没有）。
 */
export function canInstallEngineSeparately(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'android'
}

export function assertEngineInstallSupported(
  _runtimeType: string,
  platform: NodeJS.Platform = process.platform,
): void {
  // Android 上引擎随 APK 更新：单独 npm 安装会落到 $HOME/.local/bin，
  // 而 daemon 的 PATH 只有 $PREFIX/bin，装完也不会被用到（"升级成功但版本没变"）。
  if (platform !== 'android') return
  throw new RpcError('InvalidParams', '手机服务端版的引擎随 APK 更新，不支持单独安装')
}
