import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

const script = await readFile(new URL('./build-windows.mjs', import.meta.url), 'utf8')

describe('Windows desktop build', () => {
	it('routes every cargo invocation through the pinned container wrapper', async () => {
		const cargoWrapper = await readFile(new URL('./cargo', import.meta.url), 'utf8')

		expect(cargoWrapper).toContain('cargo-xwin-docker')
		expect(script).toContain("PATH: `${join(root, 'scripts')}:${process.env.PATH ?? ''}`")
		expect(script).not.toContain("'--runner'")
	})
})
