import { writeSync } from 'node:fs'
export interface RequestFact {
  endpointRole: 'server' | 'daemon'
  requestId: string
  method: string
  path: string
  status: number
  at: number
}
export function emitRequestFact(fact: RequestFact): void {
  const raw = process.env.BEECODEAI_REQUEST_FACT_FD
  if (!raw || !/^\d+$/.test(raw)) return
  try {
    writeSync(Number(raw), `${JSON.stringify(fact)}\n`)
  } catch {
    /* optional acceptance observer */
  }
}
