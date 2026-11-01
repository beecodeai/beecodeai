type ProviderConstructor = typeof import('oidc-provider').default

// 上游只支持 Node.js；Bun 下这条警告会永久打印。只遮这一条，其他 warning 必须原样透传。
const RUNTIME_WARNING = 'oidc-provider WARNING: Unsupported runtime.'

let loading: Promise<ProviderConstructor> | undefined

/**
 * oidc-provider 的唯一运行时入口：加载期间临时过滤 Unsupported runtime 警告。
 *
 * 必须用动态 import：ESM 静态 import 在模块体执行前求值，没有机会替换 console.warn。
 * 其他模块不要再静态 import oidc-provider，否则警告会从加载时机漏出。
 */
export function loadOidcProvider(): Promise<ProviderConstructor> {
  if (loading) return loading
  loading = (async () => {
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      if (args.map(String).join(' ').includes(RUNTIME_WARNING)) return
      originalWarn(...args)
    }
    try {
      return (await import('oidc-provider')).default
    } finally {
      console.warn = originalWarn
    }
  })().catch((error: unknown) => {
    loading = undefined
    throw error
  })
  return loading
}
