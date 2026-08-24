import { randomInt } from 'node:crypto'

export function generateValidationNumber(randomInteger = randomInt) {
  const value = randomInteger(1000, 10_000)
  if (!Number.isInteger(value) || value < 1000 || value > 9999) {
    throw new Error('Validation number source must return a four-digit integer')
  }
  return value
}
