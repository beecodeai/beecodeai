export const ErrorCode = {
  ParseError: 'ParseError',
  InvalidRequest: 'InvalidRequest',
  InvalidParams: 'InvalidParams',
  MethodNotFound: 'MethodNotFound',
  MethodNotAllowed: 'MethodNotAllowed',
  PayloadTooLarge: 'PayloadTooLarge',
  InternalError: 'InternalError',
  ObjectNotFound: 'ObjectNotFound',
  ComputerNotFound: 'ComputerNotFound',
  SessionNotFound: 'SessionNotFound',
  ObjectInUse: 'ObjectInUse',
  ImmutableField: 'ImmutableField',
  ComputerDeleted: 'ComputerDeleted',
  InvalidDaemonUrl: 'InvalidDaemonUrl',
  EndpointUnreachable: 'EndpointUnreachable',
  DaemonInstanceSuperseded: 'DaemonInstanceSuperseded',
  ComputerOffline: 'ComputerOffline',
  DaemonTimeout: 'DaemonTimeout',
  InvalidDaemonResponse: 'InvalidDaemonResponse',
  OutcomeUnknown: 'OutcomeUnknown',
  RepoComputerMismatch: 'RepoComputerMismatch',
  AttachmentNotReady: 'AttachmentNotReady',
  AttachmentReferenceMismatch: 'AttachmentReferenceMismatch',
  ObjectAlreadyExists: 'ObjectAlreadyExists',
  PermissionDenied: 'PermissionDenied',
  InvalidWorkflowTransition: 'InvalidWorkflowTransition',
} as const
export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode]
export class RpcError extends Error {
  constructor(
    public readonly code: ErrorCodeValue,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message)
  }
}
export function errorCodeToHttpStatus(code: ErrorCodeValue): number {
  return {
    ParseError: 400,
    InvalidRequest: 400,
    InvalidParams: 400,
    MethodNotFound: 404,
    MethodNotAllowed: 405,
    PayloadTooLarge: 413,
    InternalError: 500,
    ObjectNotFound: 404,
    ComputerNotFound: 404,
    SessionNotFound: 404,
    PermissionDenied: 403,
    AttachmentNotReady: 409,
    AttachmentReferenceMismatch: 409,
    ObjectInUse: 409,
    ImmutableField: 409,
    ComputerDeleted: 409,
    InvalidDaemonUrl: 400,
    EndpointUnreachable: 503,
    DaemonInstanceSuperseded: 409,
    ComputerOffline: 503,
    DaemonTimeout: 504,
    InvalidDaemonResponse: 502,
    OutcomeUnknown: 504,
    RepoComputerMismatch: 409,
    ObjectAlreadyExists: 409,
    InvalidWorkflowTransition: 409,
  }[code]
}
