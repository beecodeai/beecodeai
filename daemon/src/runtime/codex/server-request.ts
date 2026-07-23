/**
 * App-server can initiate JSON-RPC requests that require the daemon to reply.
 * BeeCodeAI has no approval or user-input UI, so every request must receive a
 * deterministic non-interactive response instead of keeping its turn pending.
 */
export interface CodexServerRequest {
  id: string | number
  method: string
  params?: unknown
  respond(result?: unknown): Promise<void>
  respondError(error: CodexServerRequestError): Promise<void>
}

export interface CodexServerRequestError {
  code: number
  message: string
}

export type CodexServerRequestEvent =
  | {
      type: 'server_request'
      id: string | number
      method: string
      params?: unknown
    }
  | {
      type: 'server_request_response'
      id: string | number
      method: string
      result: unknown
    }
  | {
      type: 'server_request_response'
      id: string | number
      method: string
      error: CodexServerRequestError
    }

const UNSUPPORTED_REQUEST_ERROR: CodexServerRequestError = {
  code: -32001,
  message: 'BeeCodeAI daemon does not support interactive app-server requests',
}

function rejectionFor(method: string): unknown | undefined {
  switch (method) {
    case 'execCommandApproval':
    case 'applyPatchApproval':
      return { decision: 'denied' }
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { decision: 'decline' }
    case 'item/permissions/requestApproval':
      return { permissions: {}, scope: 'turn' }
    default:
      return undefined
  }
}

/**
 * Records and answers one app-server request. Known approval methods receive
 * their protocol-level denial; everything else fails fast as unsupported.
 */
export async function rejectServerRequest(
  request: CodexServerRequest,
  emit: (event: CodexServerRequestEvent) => void,
): Promise<void> {
  emit({
    type: 'server_request',
    id: request.id,
    method: request.method,
    ...(request.params === undefined ? {} : { params: request.params }),
  })

  const response = rejectionFor(request.method)
  if (response !== undefined) {
    await request.respond(response)
    emit({
      type: 'server_request_response',
      id: request.id,
      method: request.method,
      result: response,
    })
    return
  }

  await request.respondError(UNSUPPORTED_REQUEST_ERROR)
  emit({
    type: 'server_request_response',
    id: request.id,
    method: request.method,
    error: UNSUPPORTED_REQUEST_ERROR,
  })
}
