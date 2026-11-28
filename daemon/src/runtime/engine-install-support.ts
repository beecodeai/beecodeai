/**
 * 引擎安装的平台闸门（44613、44754）。
 *
 * 单独成模块是为了可测：handler 直接读 process.platform 时，Android 分支在主流程用例里走不到；
 * 而 handler 所在的 runtime.ts 依赖一堆 SDK，测试还得跟着 mock。
 */
import { RpcError } from '../rpc'

/**
 * Android 上允许单独安装/升级的引擎。
 *
 * Pi 不在其中：它随 APK 预装在核心 `$PREFIX/bin/pi`，单独安装会落到 `~/.local/bin/pi`，
 * 而引擎发现先命中核心那份——出现「升级成功但版本没变」（本文件下面注释里的坑）。
 * 能独立装到用户目录的引擎（Claude Code / Codex / CodeBuddy）才放行。
 */
const ANDROID_SEPARABLE_ENGINES: ReadonlySet<string> = new Set(['claude', 'codex', 'codebuddy'])

/**
 * 能否单独安装/升级引擎（决定界面是否出现安装/升级动作）。
 *
 * 与「能不能跑」分开：`isSupported` 决定引擎列表里出不出现。
 */
export function canInstallEngineSeparately(
  platform: NodeJS.Platform = process.platform,
  runtimeType?: string,
): boolean {
  if (platform !== 'android') return true
  // 不知道是哪个引擎时一律拒绝：宁可少给一个按钮，也不要装出「升级成功但版本没变」。
  return runtimeType !== undefined && ANDROID_SEPARABLE_ENGINES.has(runtimeType)
}

export function assertEngineInstallSupported(
  runtimeType: string,
  platform: NodeJS.Platform = process.platform,
): void {
  if (canInstallEngineSeparately(platform, runtimeType)) return
  if (platform === 'android') {
    // Pi 是预装的，单独装会「升级成功但版本没变」；其它引擎在 Android 上根本没预装、也不支持装。
    // 两种原因分开说，API/Agent 直接调用时才不会看到与实际不符的文案。
    if (runtimeType === 'pi') {
      throw new RpcError('InvalidParams', '该引擎随 APK 预装，不支持单独安装')
    }
    throw new RpcError('InvalidParams', 'Android 主机版暂不支持安装该引擎')
  }
  throw new RpcError('InvalidParams', '此平台不支持单独安装引擎')
}
