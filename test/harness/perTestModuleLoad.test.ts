import * as assert from 'node:assert'
import { describe, test } from 'bun:test'
import { createPerTestBrowserMockInstaller, installBrowserMockForModuleLoad } from './perTest.js'

// Separate from perTest.test.ts because a module-load install takes effect while the file is collected, before any of its tests run.
describe('module-load browser mock installer', () => {
	const browserBeforeInstall = Reflect.get(globalThis, 'browser')

	describe('while the installing scope runs', () => {
		installBrowserMockForModuleLoad({ extensionId: 'module-load-extension' })
		const installBrowserMock = createPerTestBrowserMockInstaller()

		test('a test can stack its own mock with separate state', async () => {
			const browserMock = installBrowserMock({ extensionId: 'per-test-extension' })
			await browser.storage.local.set({ writtenByTest: true })
			assert.deepEqual(browserMock.readStorage(), { writtenByTest: true })
		})

		test('the module-load mock is back, without state from the earlier test', async () => {
			assert.equal(browser.runtime.id, 'module-load-extension')
			assert.deepEqual(await browser.storage.local.get(), {})
		})
	})

	test('restores the previous browser global after the installing scope', () => {
		assert.equal(Reflect.get(globalThis, 'browser'), browserBeforeInstall)
	})
})
