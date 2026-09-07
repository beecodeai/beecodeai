import type { DaemonClientError } from './daemon-client.js'
import { isDaemonPublicErrorCode } from './daemon-error-contract.js'
import { RpcError } from './errors.js'

type DaemonErrorData = {
  status?: unknown
  code?: unknown
  data?: unknown
}

export function daemonPublicRpcError(error: DaemonClientError): RpcError | undefined {
  if (error.code !== 'DaemonRpcError') return undefined
  const response = error.data as DaemonErrorData | undefined
  if (
    typeof response?.code !== 'string' ||
    !isDaemonPublicErrorCode(response.code) ||
    !Number.isInteger(response.status) ||
    Number(response.status) < 400 ||
    Number(response.status) > 599
  )
    return new RpcError('InvalidDaemonResponse', 'Daemon returned an unknown error code')
  return new RpcError(response.code, error.message, response.data, Number(response.status))
}
