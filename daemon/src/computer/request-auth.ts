import { RpcError } from '../errors'
import type { ComputerConfig } from './config'

export function authenticateComputerRequest(
  authorization: string | null,
  config: ComputerConfig | null,
): void {
  if (authorization === null)
    throw new RpcError('CredentialMissing', 'Computer credential is required')
  const match = /^([^\s]+)\s+([^\s]+)$/.exec(authorization)
  if (!match) throw new RpcError('CredentialMalformed', 'Authorization header is malformed')
  if (match[1]?.toLowerCase() !== 'computer')
    throw new RpcError('CredentialAudienceMismatch', 'Computer credential is required')
  if (!config || match[2] !== config.computerToken)
    throw new RpcError('ComputerTokenInvalid', 'Computer Token is invalid')
}
