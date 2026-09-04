export class AcceptanceUnavailableError extends Error {
  constructor(message, options) {
    super(message, options)
    this.name = 'AcceptanceUnavailableError'
    this.acceptanceStatus = 'unavailable'
  }
}

export class AcceptanceInvalidError extends Error {
  constructor(message, options) {
    super(message, options)
    this.name = 'AcceptanceInvalidError'
    this.acceptanceStatus = 'invalid'
  }
}

export function acceptanceStatus(error, fallback = 'failed') {
  return error?.acceptanceStatus === 'unavailable' || error?.acceptanceStatus === 'invalid'
    ? error.acceptanceStatus
    : fallback
}
