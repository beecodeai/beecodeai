import type { HttpClient } from '../http-transport.js'

const CANONICAL_REF = /^mention:\/\/workfile\/([1-9]\d*\/[1-9]\d*\.[a-z0-9]{1,10})$/

export function parseWorkfileRef(contentRef: string): string {
  const ref = CANONICAL_REF.exec(contentRef)?.[1]
  if (!ref) throw new Error('Invalid canonical Workfile contentRef')
  return ref
}

export class WorkfileModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  downloadUrl(workfileRef: string): string {
    return this.#http.url(`workfile/${parseWorkfileRef(workfileRef)}`)
  }

  read(workfileRef: string, signal?: AbortSignal): Promise<Response> {
    return this.#http.request(
      `workfile/${parseWorkfileRef(workfileRef)}`,
      new URLSearchParams(),
      signal,
    )
  }
}
