/**
 * 既有业务测试早于「所有 create 必须带 timezone」的约定。
 * 这里给测试 HTTP 的 /api/task/create 请求补一个测试时区，避免每个用例重复；
 * 时区契约本身由 recurring-timezone.test.ts 用 x-test-raw-task-create 绕过本 shim 单独覆盖。
 */
const originalFetch = globalThis.fetch
const installed = Symbol.for('beecodeai.test.default-task-timezone')
const globals = globalThis as typeof globalThis & { [installed]?: boolean }

if (!globals[installed]) {
  globals[installed] = true
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    try {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = (
        init?.method ?? (input instanceof Request ? input.method : 'GET')
      ).toUpperCase()
      if (url.endsWith('/api/task/create') && method === 'POST') {
        const headers = new Headers(
          init?.headers ?? (input instanceof Request ? input.headers : undefined),
        )
        if (!headers.has('x-test-raw-task-create') && typeof init?.body === 'string') {
          const parsed = JSON.parse(init.body) as Record<string, unknown>
          if (parsed.timezone === undefined && parsed.replaceTaskId === undefined) {
            parsed.timezone = 'Asia/Shanghai'
            init = { ...init, body: JSON.stringify(parsed) }
          }
        }
      }
    } catch {
      // 不是本约定的 JSON 请求：原样放行。
    }
    return originalFetch(input, init)
  }
}
