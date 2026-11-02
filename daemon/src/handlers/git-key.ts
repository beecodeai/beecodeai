import { getBeecodeaiDir } from '../env-config'
import { RpcError, type RpcHandler } from '../rpc'
import { ensureGitKey, GitKeyError, readGitKey } from '../services/git-key'
import { getLoginEnvironment } from '../services/login-shell'

/**
 * 设备 SSH 密钥的读/生成。两个 RPC 都没有入参：密钥固定在本机用户目录，
 * 不按仓库或 host 区分（一把密钥可以配到多个平台与仓库）。
 */
async function environment(): Promise<Readonly<Record<string, string>>> {
  return await getLoginEnvironment(getBeecodeaiDir())
}

const status: RpcHandler = async () => await readGitKey(await environment())

const generate: RpcHandler = async () => {
  try {
    return await ensureGitKey(await environment())
  } catch (error) {
    // 已知失败（有口令 / 读不到公钥）带的是可行动的文案，必须让用户看到；
    // 其余错误保持泛化，避免把内部细节和路径抖出去。
    if (error instanceof GitKeyError) throw new RpcError('GitKeyGenerateFailed', error.message)
    console.error('[git-key] generate failed:', error)
    throw new RpcError('GitKeyGenerateFailed', '生成 SSH 密钥失败，请查看电脑端日志')
  }
}

export function createGitKeyHandlers() {
  return { status, generate }
}
