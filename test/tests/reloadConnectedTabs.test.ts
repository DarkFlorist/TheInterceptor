import * as assert from 'assert'
import { describe, test } from 'bun:test'
import type { WebsiteTabConnections } from '../../app/ts/types/user-interface-types.js'

type RuntimeMessage = {
	readonly method?: string
}

type BrowserMockOptions = {
	readonly currentTabQueryError?: Error
	readonly tabs?: readonly { readonly id: number, readonly url?: string, readonly active: boolean }[]
	readonly reloadError?: Error
	readonly reloadErrorsByTab?: ReadonlyMap<number, Error>
}

function installBrowserMock(options: BrowserMockOptions) {
	const storageState: Record<string, unknown> = {}
	const sentMessages: RuntimeMessage[] = []
	const reloadedTabs: number[] = []
	const getStorageItems = (keys?: string | string[] | Record<string, unknown> | null) => {
		if (keys === undefined || keys === null) return { ...storageState }
		if (Array.isArray(keys)) return Object.fromEntries(keys.map((key) => [key, storageState[key]]))
		if (typeof keys === 'string') return { [keys]: storageState[keys] }
		return Object.fromEntries(Object.entries(keys).map(([key, defaultValue]) => [key, key in storageState ? storageState[key] : defaultValue]))
	}

	Object.defineProperty(globalThis, 'browser', {
		configurable: true,
		writable: true,
		value: {
			runtime: {
				lastError: null,
				async sendMessage(message: RuntimeMessage) {
					sentMessages.push(message)
					return undefined
				},
				getManifest: () => ({ manifest_version: 3 }),
				getURL: (path: string) => `chrome-extension://test-extension${ path }`,
				onMessage: { addListener: () => undefined, removeListener: () => undefined },
				onConnect: { addListener: () => undefined, removeListener: () => undefined },
			},
			storage: {
				local: {
					async get(keys?: string | string[] | Record<string, unknown> | null) { return getStorageItems(keys) },
					async set(items: Record<string, unknown>) { Object.assign(storageState, items) },
					async remove(keys: string | string[]) {
						for (const key of Array.isArray(keys) ? keys : [keys]) delete storageState[key]
					},
				},
			},
			tabs: {
				async query({ active }: { readonly active?: boolean }) {
					if (options.currentTabQueryError !== undefined) throw options.currentTabQueryError
					return (options.tabs ?? []).filter((tab) => active === undefined || tab.active === active)
				},
				async get() { return undefined },
				async update() { return undefined },
				async reload(tabId: number) {
					reloadedTabs.push(tabId)
					const tabError = options.reloadErrorsByTab?.get(tabId) ?? options.reloadError
					if (tabError !== undefined) throw tabError
				},
				onUpdated: { addListener: () => undefined, removeListener: () => undefined },
				onRemoved: { addListener: () => undefined, removeListener: () => undefined },
			},
			windows: {
				async get() { return undefined },
				async update() { return undefined },
			},
			action: {
				async setIcon() { return undefined },
				async setTitle() { return undefined },
				async setBadgeText() { return undefined },
				async setBadgeBackgroundColor() { return undefined },
			},
			browserAction: {
				async setIcon() { return undefined },
				async setTitle() { return undefined },
				async setBadgeText() { return undefined },
				async setBadgeBackgroundColor() { return undefined },
			},
		},
	})
	Object.defineProperty(globalThis, 'chrome', { configurable: true, writable: true, value: { runtime: { id: 'test-extension' } } })

	return { sentMessages, reloadedTabs }
}

async function loadModules() {
	return {
		...await import('../../app/ts/background/reloadConnectedTabs.js'),
		...await import('../../app/ts/background/errorDiagnosticsStorage.js'),
	}
}

const websiteTabConnections: WebsiteTabConnections = new Map([[10, { connections: {} }]])
const multiTabWebsiteTabConnections: WebsiteTabConnections = new Map([
	[10, { connections: {} }],
	[11, { connections: {} }],
])

describe('reloadConnectedTabs', () => {
	test('propagates current-tab lookup failure without reloading a subset of tabs', async () => {
		const failure = new Error('Current tab lookup failed')
		const { reloadedTabs } = installBrowserMock({ currentTabQueryError: failure })
		const { reloadConnectedTabs } = await loadModules()
		await assert.rejects(reloadConnectedTabs(websiteTabConnections), (error) => error === failure)
		assert.deepEqual(reloadedTabs, [])
	})

	test('keeps the Interceptor page open when Chrome prerendered a website in its tab', async () => {
		const { reloadedTabs } = installBrowserMock({ tabs: [
			{ id: 10, url: 'chrome-extension://test-extension/html3/settingsViewV3.html', active: true },
			{ id: 11, active: false },
		] })
		const { reloadConnectedTabs } = await loadModules()

		await reloadConnectedTabs(multiTabWebsiteTabConnections)

		assert.deepEqual(reloadedTabs, [11])
	})

	test('ignores tabs that disappeared before reload', async () => {
		const { sentMessages, reloadedTabs } = installBrowserMock({ reloadError: new Error('No tab with id: 10.') })
		const { reloadConnectedTabs, getLatestUnexpectedError } = await loadModules()

		await reloadConnectedTabs(websiteTabConnections)

		assert.deepEqual(reloadedTabs, [10])
		assert.equal(await getLatestUnexpectedError(), undefined)
		assert.deepEqual(sentMessages, [])
	})

	test('ignores Firefox invalid tab reload errors', async () => {
		const { sentMessages, reloadedTabs } = installBrowserMock({ reloadError: new Error('Invalid tab ID: 10') })
		const { reloadConnectedTabs, getLatestUnexpectedError } = await loadModules()

		await reloadConnectedTabs(websiteTabConnections)

		assert.deepEqual(reloadedTabs, [10])
		assert.equal(await getLatestUnexpectedError(), undefined)
		assert.deepEqual(sentMessages, [])
	})

	test('records unexpected reload failures', async () => {
		const { reloadedTabs } = installBrowserMock({ reloadError: new Error('reload failed') })
		const { reloadConnectedTabs, getLatestUnexpectedError } = await loadModules()

		await reloadConnectedTabs(websiteTabConnections)

		const latestUnexpectedError = await getLatestUnexpectedError()
		assert.deepEqual(reloadedTabs, [10])
		assert.equal(latestUnexpectedError?.data.message, 'reload failed')
		assert.equal(latestUnexpectedError?.data.code, 'connected_tab_reload_failed')
	})

	test('continues reloading later tabs after a missing-tab race', async () => {
		const { sentMessages, reloadedTabs } = installBrowserMock({ reloadErrorsByTab: new Map([[10, new Error('No tab with id: 10.')]]) })
		const { reloadConnectedTabs, getLatestUnexpectedError } = await loadModules()

		await reloadConnectedTabs(multiTabWebsiteTabConnections)

		assert.deepEqual(reloadedTabs, [10, 11])
		assert.equal(await getLatestUnexpectedError(), undefined)
		assert.deepEqual(sentMessages, [])
	})

	test('continues reloading later tabs after an unexpected reload failure', async () => {
		const { reloadedTabs } = installBrowserMock({ reloadErrorsByTab: new Map([[10, new Error('reload failed')]]) })
		const { reloadConnectedTabs, getLatestUnexpectedError } = await loadModules()

		await reloadConnectedTabs(multiTabWebsiteTabConnections)

		const latestUnexpectedError = await getLatestUnexpectedError()
		assert.deepEqual(reloadedTabs, [10, 11])
		assert.equal(latestUnexpectedError?.data.message, 'reload failed')
		assert.equal(latestUnexpectedError?.data.code, 'connected_tab_reload_failed')
	})
})
