const MODEL_SUFFIX_RE = /\[([\d.]+)([km])\]$/i
const MULTIPLIERS: Record<string, number> = { k: 1_000, m: 1_000_000 }
export function parseModelWithContextWindow(raw: string | undefined) {
  if (!raw) return undefined
  const match = raw.match(MODEL_SUFFIX_RE)
  if (!match) return { clean: raw }
  const suffix = match[2]
  const number = match[1]
  if (!suffix || !number) return { clean: raw }
  const multiplier = MULTIPLIERS[suffix.toLowerCase()]
  const value = Number.parseFloat(number)
  if (!multiplier || Number.isNaN(value)) return { clean: raw }
  return { clean: raw.slice(0, match.index).trim() }
}
