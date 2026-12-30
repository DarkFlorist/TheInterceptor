import * as assert from 'assert'
import { describe, test } from 'bun:test'
import { flushMicrotasks } from '../harness/async.js'

const defineGlobal = (name: PropertyKey, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })

function installBrowserMock() {
	const storageState: Record<string, unknown> = {}
	defineGlobal('browser', {
		storage: {
			local: {
				async get(keys?: string | string[] | Record<string, unknown> | null) {
					if (keys === undefined || keys === null) return { ...storageState }
					if (Array.isArray(keys)) return Object.fromEntries(keys.map((key) => [key, storageState[key]]))
					if (typeof keys === 'string') return { [keys]: storageState[keys] }
					return Object.fromEntries(Object.entries(keys).map(([key, defaultValue]) => [key, key in storageState ? storageState[key] : defaultValue]))
				},
				async set(items: Record<string, unknown>) {
					Object.assign(storageState, items)
				},
				async remove(keys: string | string[]) {
					for (const key of Array.isArray(keys) ? keys : [keys]) delete storageState[key]
				},
			},
		},
	})
	return storageState
}

describe('website access migration', () => {
	test('sanitizes stored remote website icons', async () => {
		const storageState = installBrowserMock()
		const { migrateWebsiteAccess } = await import('../../app/ts/background/websiteAccessMigration.js')
		storageState.websiteAccess = [
			{ website: { websiteOrigin: 'remote.example', icon: 'https://remote.example/favicon.png', title: 'Remote' }, access: true },
			{ website: { websiteOrigin: 'cached.example', icon: 'data:image/png;base64,Y2FjaGVk', title: 'Cached' }, access: true },
		]

		await migrateWebsiteAccess()

		assert.equal(Array.isArray(storageState.websiteAccess), true)
		if (!Array.isArray(storageState.websiteAccess)) throw new Error('Expected websiteAccess to remain an array')
		assert.equal(storageState.websiteAccess[0]?.website.icon, undefined)
		assert.equal(storageState.websiteAccess[1]?.website.icon, 'data:image/png;base64,Y2FjaGVk')
	})

	test('waits for a running settings change instead of writing over it', async () => {
		const storageState = installBrowserMock()
		const { migrateWebsiteAccess } = await import('../../app/ts/background/websiteAccessMigration.js')
		const { websiteAccessStorageWrite } = await import('../../app/ts/background/settings.js')
		const { runSettingsStorageTransaction } = await import('../../app/ts/background/settingsStorageTransaction.js')
		const storedBefore = [{ website: { websiteOrigin: 'remote.example', icon: 'https://remote.example/favicon.png', title: 'Remote' }, access: true }]
		storageState.websiteAccess = storedBefore
		const change = Promise.withResolvers<void>()
		const running = runSettingsStorageTransaction(async () => {
			await change.promise
			return { writes: [websiteAccessStorageWrite([])], result: undefined }
		})
		const migration = migrateWebsiteAccess()
		await flushMicrotasks()
		assert.equal(storageState.websiteAccess, storedBefore)
		change.resolve()
		await Promise.all([running, migration])
		assert.deepEqual(storageState.websiteAccess, [])
	})
})
