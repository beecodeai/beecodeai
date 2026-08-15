import { describe, expect, it } from 'vitest'
import { parseProductionAcceptanceArgs } from '../../../src/acceptance/production/options'

describe('production acceptance options', () => {
  it('requires one absolute env file in formal mode', () => {
    expect(
      parseProductionAcceptanceArgs(['--acceptance-env-file=/secure/acceptance.env'], {
        diagnostic: false,
      }),
    ).toEqual({ diagnosticOnly: false, envFile: '/secure/acceptance.env', runtime: null })
  })

  it.each(['--runtime=claude', '--skip-webapp', '--keep-artifacts', '--mode=test'])(
    'rejects formal scope reduction option %s',
    (option) => {
      expect(() =>
        parseProductionAcceptanceArgs(['--acceptance-env-file=/secure/acceptance.env', option], {
          diagnostic: false,
        }),
      ).toThrow(/not allowed in formal acceptance/)
    },
  )

  it('requires exactly one canonical runtime in diagnostic mode', () => {
    expect(
      parseProductionAcceptanceArgs(
        ['--runtime=pi', '--acceptance-env-file=/secure/acceptance.env'],
        {
          diagnostic: true,
        },
      ),
    ).toEqual({ diagnosticOnly: true, envFile: '/secure/acceptance.env', runtime: 'pi' })
    expect(() =>
      parseProductionAcceptanceArgs(['--acceptance-env-file=/secure/acceptance.env'], {
        diagnostic: true,
      }),
    ).toThrow(/--runtime is required/)
    expect(() =>
      parseProductionAcceptanceArgs(
        ['--runtime=future', '--acceptance-env-file=/secure/acceptance.env'],
        {
          diagnostic: true,
        },
      ),
    ).toThrow(/Unsupported managed runtime type/)
  })

  it.each([
    [],
    ['--acceptance-env-file=relative.env'],
    ['--acceptance-env-file=/a', '--acceptance-env-file=/b'],
    ['--acceptance-env-file=/a', '--unknown'],
  ])('fails closed for invalid arguments %j', (args) => {
    expect(() => parseProductionAcceptanceArgs(args, { diagnostic: false })).toThrow()
  })
})
