export const ErrorCode = {
  ParseError: 'ParseError',
  InvalidRequest: 'InvalidRequest',
  InvalidParams: 'InvalidParams',
  MethodNotFound: 'MethodNotFound',
  MethodNotAllowed: 'MethodNotAllowed',
  PayloadTooLarge: 'PayloadTooLarge',
  InternalError: 'InternalError',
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
  }[code]
}
