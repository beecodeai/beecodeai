import type { DaemonClientError } from './daemon-client.js'
import { RpcError } from './errors.js'

type DaemonErrorData = {
  status?: unknown
  code?: unknown
  data?: unknown
}

export function daemonRpcError(error: DaemonClientError): RpcError | undefined {
  if (error.code !== 'DaemonRpcError') return undefined
  const response = error.data as DaemonErrorData | undefined
  if (typeof response?.code !== 'string' || response.code.length === 0)
    return new RpcError('InvalidDaemonResponse', 'Daemon returned an invalid error')
  const status = Number(response.status)
  return new RpcError(
    response.code,
    error.message,
    response.data,
    Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined,
  )
}
