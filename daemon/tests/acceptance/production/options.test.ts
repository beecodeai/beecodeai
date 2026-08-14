import { describe, expect, it } from 'vitest'
import { parseProductionAcceptanceArgs } from './options.mjs'

describe('production acceptance options', () => {
  it('requires one absolute env file in formal mode', () => {
    expect(
      parseProductionAcceptanceArgs(['--env-file=/secure/acceptance.env'], { diagnostic: false }),
    ).toEqual({ diagnosticOnly: false, envFile: '/secure/acceptance.env', runtime: null })
  })

  it.each([
    '--runtime=claude',
    '--skip-webapp',
    '--keep-artifacts',
    '--mode=test',
  ])('rejects formal scope reduction option %s', (option) => {
    expect(() =>
      parseProductionAcceptanceArgs(['--env-file=/secure/acceptance.env', option], {
        diagnostic: false,
      }),
    ).toThrow(/not allowed in formal acceptance/)
  })

  it('requires exactly one canonical runtime in diagnostic mode', () => {
    expect(
      parseProductionAcceptanceArgs(['--runtime=pi', '--env-file=/secure/acceptance.env'], {
        diagnostic: true,
      }),
    ).toEqual({ diagnosticOnly: true, envFile: '/secure/acceptance.env', runtime: 'pi' })
    expect(() =>
      parseProductionAcceptanceArgs(['--env-file=/secure/acceptance.env'], { diagnostic: true }),
    ).toThrow(/--runtime is required/)
    expect(() =>
      parseProductionAcceptanceArgs(['--runtime=future', '--env-file=/secure/acceptance.env'], {
        diagnostic: true,
      }),
    ).toThrow(/Unsupported managed runtime type/)
  })

  it.each([
    [],
    ['--env-file=relative.env'],
    ['--env-file=/a', '--env-file=/b'],
    ['--env-file=/a', '--unknown'],
  ])('fails closed for invalid arguments %j', (args) => {
    expect(() => parseProductionAcceptanceArgs(args, { diagnostic: false })).toThrow()
  })
})
