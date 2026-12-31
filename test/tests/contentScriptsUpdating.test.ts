import * as assert from 'assert'
import * as fs from 'node:fs'
import { runInNewContext } from 'node:vm'
import { beforeEach, describe, test } from 'bun:test'
import { waitFor } from '../harness/async.js'
import { replaceGlobal } from '../harness/globals.js'
import { createPerTestRestorer } from '../harness/perTest.js'
import { installManualTimers } from '../harness/timers.js'
import { withSilencedConsole } from './consoleSilence.js'
import { getManifestV2IsolatedWorldInjections, getPageWorldScriptPaths } from '../../app/ts/utils/contentScriptInjectionArtifacts.js'
import type { WebsiteAccessArray } from '../../app/ts/types/websiteAccessTypes.js'

import type { WebsiteAccessTransactionOutcome } from '../../app/ts/background/settingsTransactions.js'

async function assertRolledBack(transaction: Promise<WebsiteAccessTransactionOutcome>, error: Error) {
	const outcome = await transaction
	assert.equal(outcome.status, 'failed')
	if (outcome.status !== 'failed') throw new Error('Expected a failed transaction')
	assert.equal(outcome.storage, 'rolled-back')
	assert.equal(outcome.error, error)
	assert.notEqual(outcome.committedChange, undefined)
	return outcome
}

type RuntimeMessage = {
	readonly method?: string
	readonly data?: { readonly message?: string, readonly code?: string }
}

type BrowserMockOptions = {
	readonly metamaskCompatibilityMode?: boolean
	readonly manifestVersion?: 2 | 3
	// Firefox 128 and later. Without it the mock behaves like the older Firefox versions the extension still supports.
	readonly firefoxSupportsMainWorld?: boolean
	readonly registerError?: Error
	readonly registerErrors?: readonly (Error | undefined)[]
	readonly registerWait?: Promise<void>
	readonly onRegister?: () => void
	readonly updateError?: Error
	readonly registeredContentScriptIds?: readonly string[]
	readonly registeredContentScripts?: readonly RegisteredContentScript[]
	readonly websiteAccess?: WebsiteAccessArray
	readonly storageGetErrorAfterSet?: Error
	readonly settingsReadError?: Error
	readonly storageGetWaits?: readonly (Promise<void> | undefined)[]
	readonly onStorageGet?: () => void
	readonly tabsQueryError?: Error
}

type ManifestV2RegistrationOperation = 'register' | 'unregister' | 'register MAIN' | 'unregister MAIN'
type ManifestV2ContentScriptOptions = browser.contentScripts.RegisteredContentScriptOptions & { readonly world?: string, readonly matchOriginAsFallback?: boolean }

type RegisteredContentScript = {
	readonly id: string
	readonly js?: readonly string[]
	readonly excludeMatches?: readonly string[]
}

function installBrowserMock({ metamaskCompatibilityMode, manifestVersion = 3, firefoxSupportsMainWorld = false, registerError, registerErrors, registerWait, onRegister, updateError, registeredContentScriptIds = [], registeredContentScripts: initialRegisteredContentScripts, websiteAccess, storageGetErrorAfterSet, settingsReadError, storageGetWaits, onStorageGet, tabsQueryError }: BrowserMockOptions = {}) {
	const storageState: Record<string, unknown> = {
		...(metamaskCompatibilityMode === undefined ? {} : { metamaskCompatibilityMode }),
		...(websiteAccess === undefined ? {} : { websiteAccess }),
	}
	const sentMessages: RuntimeMessage[] = []
	const reloadedTabs: number[] = []
	const defaultScriptFilesById = new Map<string, readonly string[]>([
		['inpage', ['/inpage/js/inpage.js']],
		['inpage2', ['/vendor/webextension-polyfill/dist/browser-polyfill.js', '/inpage/js/listenContentScript.js', '/inpage/js/listenContentScriptBootstrap.js']],
	])
	const registeredContentScripts = new Map((initialRegisteredContentScripts ?? registeredContentScriptIds.map((id) => ({ id, js: defaultScriptFilesById.get(id) }))).map((registration) => [registration.id, registration]))
	const scriptingOperations: string[] = []
	const unregisteredContentScriptIdBatches: string[][] = []
	const pendingRegisterErrors = [...registerErrors ?? (registerError === undefined ? [] : [registerError])]
	let failNextStorageGet = false
	const pendingStorageGetWaits = [...storageGetWaits ?? []]
	const manifestV2Registrations = new Set<ManifestV2ContentScriptOptions>()
	const manifestV2RegistrationOperations: ManifestV2RegistrationOperation[] = []
	const failingManifestV2Operations: ManifestV2RegistrationOperation[] = []
	const recordManifestV2Operation = (operation: ManifestV2RegistrationOperation) => {
		manifestV2RegistrationOperations.push(operation)
		if (failingManifestV2Operations[0] !== operation) return
		failingManifestV2Operations.shift()
		throw new Error(`${ operation } failed`)
	}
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
				getManifest: () => ({ manifest_version: manifestVersion }),
				getURL: (path: string) => `moz-extension://test${ path }`,
				onMessage: { addListener: () => undefined, removeListener: () => undefined },
				onConnect: { addListener: () => undefined, removeListener: () => undefined },
			},
			storage: {
			local: {
				async get(keys?: string | string[] | Record<string, unknown> | null) {
					if (Array.isArray(keys) && keys.includes('websiteAccess') && settingsReadError !== undefined) throw settingsReadError
					if (failNextStorageGet && storageGetErrorAfterSet !== undefined) {
						failNextStorageGet = false
						throw storageGetErrorAfterSet
					}
					const storageItems = getStorageItems(keys)
					onStorageGet?.()
					await pendingStorageGetWaits.shift()
						return storageItems
					},
				async set(items: Record<string, unknown>) {
					Object.assign(storageState, items)
					if ('metamaskCompatibilityMode' in items && !('websiteAccess' in items)) failNextStorageGet = true
				},
					async remove(keys: string | string[]) {
						for (const key of Array.isArray(keys) ? keys : [keys]) delete storageState[key]
					},
				},
			},
			scripting: {
				async unregisterContentScripts(filter?: { readonly ids?: readonly string[] }) {
					scriptingOperations.push('unregister')
					const ids = filter?.ids === undefined ? [...registeredContentScripts.keys()] : [...filter.ids]
					unregisteredContentScriptIdBatches.push(ids)
					for (const id of ids) registeredContentScripts.delete(id)
				},
				async getRegisteredContentScripts() { return [...registeredContentScripts.values()] },
				async registerContentScripts(scripts: readonly RegisteredContentScript[]) {
					scriptingOperations.push('register')
					onRegister?.()
					await registerWait
					const nextRegisterError = pendingRegisterErrors.shift()
					if (nextRegisterError !== undefined) throw nextRegisterError
					for (const script of scripts) registeredContentScripts.set(script.id, script)
				},
				async updateContentScripts(scripts: readonly RegisteredContentScript[]) {
					scriptingOperations.push('update')
					if (updateError !== undefined) throw updateError
					for (const script of scripts) registeredContentScripts.set(script.id, script)
				},
			},
			tabs: {
				async query() {
					if (tabsQueryError !== undefined) throw tabsQueryError
					return [{ id: 42, url: 'https://example.com/' }]
				},
				async get() { return { id: 42, url: 'https://example.com/' } },
				async update() { return undefined },
				async reload(tabId: number) { reloadedTabs.push(tabId) },
				onUpdated: { addListener: () => undefined, removeListener: () => undefined },
				onRemoved: { addListener: () => undefined, removeListener: () => undefined },
			},
			windows: {
				async get() { return undefined },
				async update() { return undefined },
			},
			extensionTypes: { RunAt: { DOCUMENT_START: 'document_start' }, ...firefoxSupportsMainWorld ? { ExecutionWorld: { ISOLATED: 'ISOLATED', MAIN: 'MAIN' } } : {} },
			contentScripts: {
				async register(options: ManifestV2ContentScriptOptions) {
					// Like Firefox before 128, which rejects the option by name.
					const unsupportedOption = firefoxSupportsMainWorld ? undefined : ['world', 'matchOriginAsFallback'].find((option) => option in options)
					if (unsupportedOption !== undefined) throw new Error(`Unexpected property "${ unsupportedOption }"`)
					const isMainWorld = options.world === 'MAIN'
					recordManifestV2Operation(isMainWorld ? 'register MAIN' : 'register')
					manifestV2Registrations.add(options)
					return {
						async unregister() {
							// Like Firefox, it drops the registration before it can fail, and works only once.
							if (!manifestV2Registrations.delete(options)) throw new Error('Content script already unregistered')
							recordManifestV2Operation(isMainWorld ? 'unregister MAIN' : 'unregister')
						},
					}
				},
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

	return {
		sentMessages,
		getStorageState() { return { ...storageState } },
		getRegisteredContentScripts() { return [...registeredContentScripts.values()] },
		getScriptingOperations() { return [...scriptingOperations] },
		getUnregisteredContentScriptIdBatches() { return unregisteredContentScriptIdBatches.map((ids) => [...ids]) },
		getReloadedTabs() { return [...reloadedTabs] },
		getManifestV2Registrations() { return [...manifestV2Registrations] },
		getManifestV2RegistrationOperations() { return [...manifestV2RegistrationOperations] },
		failNextManifestV2Operation(operation: ManifestV2RegistrationOperation) { failingManifestV2Operations.push(operation) },
	}
}

function createDeferred() {
	let resolvePromise: (() => void) | undefined
	const promise = new Promise<void>((resolve) => { resolvePromise = resolve })
	return {
		promise,
		resolve() {
			if (resolvePromise === undefined) throw new Error('Deferred promise resolver was unavailable')
			resolvePromise()
		},
	}
}

async function loadModules() {
	const modules = {
		...await import('../../app/ts/utils/contentScriptsUpdating.js'),
		...await import('../../app/ts/background/contentScriptInjectionStrategy.js'),
		...await import('../../app/ts/background/contentScriptInjectionConfigurationLoader.js'),
		...await import('../../app/ts/background/errorDiagnosticsStorage.js'),
	}
	return {
		...modules,
		updateContentScriptInjectionStrategyManifestV3: async () => await modules.updateContentScriptInjectionStrategyManifestV3(await modules.getContentScriptInjectionConfiguration()),
	}
}

function getManifestV2WebAccessibleResources() {
	const manifest: unknown = JSON.parse(fs.readFileSync('app/manifestV2.json', 'utf8'))
	if (typeof manifest !== 'object' || manifest === null || !('web_accessible_resources' in manifest)) throw new Error('Manifest V2 must declare web-accessible resources')
	const resources = manifest.web_accessible_resources
	if (!Array.isArray(resources) || !resources.every((resource) => typeof resource === 'string')) throw new Error('Manifest V2 web-accessible resources must be strings')
	return resources
}

function getManifestV3WebAccessibleResources() {
	const manifest: unknown = JSON.parse(fs.readFileSync('app/manifestV3.json', 'utf8'))
	if (typeof manifest !== 'object' || manifest === null || !('web_accessible_resources' in manifest)) throw new Error('Manifest V3 must declare web-accessible resources')
	const resourceGroups = manifest.web_accessible_resources
	if (!Array.isArray(resourceGroups)) throw new Error('Manifest V3 web-accessible resources must be grouped')
	return resourceGroups.flatMap((resourceGroup) => {
		if (typeof resourceGroup !== 'object' || resourceGroup === null || !('resources' in resourceGroup) || !('matches' in resourceGroup)) throw new Error('Manifest V3 resource group must declare resources and matches')
		const resources = resourceGroup.resources
		const matches = resourceGroup.matches
		if (!Array.isArray(resources) || !resources.every((resource) => typeof resource === 'string')) throw new Error('Manifest V3 resources must be strings')
		if (!Array.isArray(matches) || !matches.every((match) => typeof match === 'string')) throw new Error('Manifest V3 matches must be strings')
		return matches.includes('<all_urls>') ? resources : []
	})
}

describe('content script injection strategy', () => {
	// A failed refresh schedules a retry. A successful one drops it, so no retry left over from one test can run in the next.
	beforeEach(async () => {
		installBrowserMock()
		await (await loadModules()).refreshContentScriptInjectionStrategy()
	})

	const disabledWebsiteAccess: WebsiteAccessArray = [{
		website: { websiteOrigin: 'disabled.test', title: 'Disabled website', icon: undefined },
		addressAccess: [],
		access: false,
		interceptorDisabled: true,
		declarativeNetRequestBlockMode: 'disabled',
	}]

	test('selects the disabled MV2 document-start artifact for malformed compatibility values', () => {
		const maliciousValue = 'true); globalThis.unexpectedCodeExecution = true; Reflect.set(globalThis, Symbol.for("ignored"), (true'
		assert.equal(getManifestV2IsolatedWorldInjections(maliciousValue).at(-1)?.file, 'inpage/js/document_start.js')
	})

	test('creates valid manifest v3 exclusions without admitting malformed stored origins', async () => {
		installBrowserMock()
		const { getManifestV3ExcludeMatches } = await loadModules()

		assert.deepEqual(getManifestV3ExcludeMatches([
			'',
			'example.com',
			'localhost:3000',
			'127.0.0.1:8545',
			'[::1]:8545',
			'https://secure.example',
			'https://localhost:4443',
			'https://invalid.example/path',
		]), [
			'file:///*',
			'http://example.com:80/*',
			'https://example.com:443/*',
			'http://localhost:3000/*',
			'https://localhost:3000/*',
			'http://127.0.0.1:8545/*',
			'https://127.0.0.1:8545/*',
			'http://[::1]:8545/*',
			'https://[::1]:8545/*',
			'https://secure.example:443/*',
			'https://localhost:4443/*',
		])
	})

	test('compatibility setting changes refresh the current manifest strategy and reload connected tabs only when the mode changes', async () => {
		for (const manifestVersion of [2, 3] as const) {
			const { getManifestV2Registrations, getManifestV2RegistrationOperations, getRegisteredContentScripts, getReloadedTabs, getScriptingOperations } = installBrowserMock({ manifestVersion })
			const { setMetamaskCompatibilityMode } = await import('../../app/ts/background/metamaskCompatibilityMode.js')
			await setMetamaskCompatibilityMode(new Map([[42, { connections: {} }]]), true)

			assert.deepEqual(getReloadedTabs(), [42])
			if (manifestVersion === 2) assert.deepEqual(getManifestV2Registrations().map(({ js }) => js?.at(-1)), [{ file: '/inpage/js/document_start-metamask-compatibility.js' }])
			else assert.deepEqual(getRegisteredContentScripts().find(({ id }) => id === 'inpage')?.js, ['/inpage/js/inpage-metamask-compatibility.js'])

			const operationsAfterChange = [getScriptingOperations(), getManifestV2RegistrationOperations()]
			await setMetamaskCompatibilityMode(new Map([[42, { connections: {} }]]), true)
			assert.deepEqual(getReloadedTabs(), [42])
			assert.deepEqual([getScriptingOperations(), getManifestV2RegistrationOperations()], operationsAfterChange)
		}
	})

	test('compatibility setting changes remain saved when the best-effort manifest v3 bootstrap refresh fails', async () => {
		const registrationError = new Error('compatibility registration refresh failed')
		const { getRegisteredContentScripts, getReloadedTabs, getStorageState } = installBrowserMock({
			metamaskCompatibilityMode: false,
			registerErrors: [registrationError],
			registeredContentScriptIds: ['inpage', 'inpage2'],
		})
		const { setMetamaskCompatibilityMode } = await import('../../app/ts/background/metamaskCompatibilityMode.js')
		const { getLatestUnexpectedError } = await loadModules()

		await withSilencedConsole(async () => await setMetamaskCompatibilityMode(new Map([[42, { connections: {} }]]), true))

		assert.equal(getStorageState().metamaskCompatibilityMode, true)
		assert.deepEqual(getRegisteredContentScripts().find(({ id }) => id === 'inpage')?.js, ['/inpage/js/inpage.js'])
		assert.deepEqual(getReloadedTabs(), [])
		assert.equal((await getLatestUnexpectedError())?.data.code, 'page_world_provider_bootstrap_refresh_failed')
	})

	test('compatibility setting changes remain saved when the best-effort post-update configuration read fails', async () => {
		const configurationReadError = new Error('post-update configuration read failed')
		const { getReloadedTabs, getScriptingOperations, getStorageState } = installBrowserMock({
			metamaskCompatibilityMode: false,
			registeredContentScriptIds: ['inpage', 'inpage2'],
			storageGetErrorAfterSet: configurationReadError,
		})
		const { setMetamaskCompatibilityMode } = await import('../../app/ts/background/metamaskCompatibilityMode.js')

		await withSilencedConsole(async () => await setMetamaskCompatibilityMode(new Map([[42, { connections: {} }]]), true))

		assert.equal(getStorageState().metamaskCompatibilityMode, true)
		assert.deepEqual(getScriptingOperations(), [])
		assert.deepEqual(getReloadedTabs(), [])
	})

	test('compatibility setting changes do not require an unrelated settings read before saving', async () => {
		const settingsReadError = new Error('general settings unavailable')
		const { getStorageState } = installBrowserMock({
			metamaskCompatibilityMode: false,
			settingsReadError,
		})
		const { setMetamaskCompatibilityMode } = await import('../../app/ts/background/metamaskCompatibilityMode.js')
		const { getLatestUnexpectedError } = await loadModules()

		await withSilencedConsole(async () => await setMetamaskCompatibilityMode(new Map(), true))

		assert.equal(getStorageState().metamaskCompatibilityMode, true)
		// Registration reads approvals directly; unrelated RPC/settings reads cannot fail this refresh.
		assert.equal(await getLatestUnexpectedError(), undefined)
	})

	test('compatibility setting changes update registration before best-effort reload target lookup', async () => {
		const tabLookupError = new Error('active tab lookup failed')
		const { getRegisteredContentScripts, getReloadedTabs, getScriptingOperations, getStorageState } = installBrowserMock({
			metamaskCompatibilityMode: false,
			registeredContentScriptIds: ['inpage', 'inpage2'],
			tabsQueryError: tabLookupError,
		})
		const { setMetamaskCompatibilityMode } = await import('../../app/ts/background/metamaskCompatibilityMode.js')

		await withSilencedConsole(async () => await setMetamaskCompatibilityMode(new Map([[42, { connections: {} }]]), true))

		assert.equal(getStorageState().metamaskCompatibilityMode, true)
		assert.deepEqual(getRegisteredContentScripts().find(({ id }) => id === 'inpage')?.js, ['/inpage/js/inpage-metamask-compatibility.js'])
		assert.deepEqual(getScriptingOperations(), ['unregister', 'register', 'update'])
		assert.deepEqual(getReloadedTabs(), [])
	})

	test('failed best-effort compatibility refresh preserves its setting and a newer website access update', async () => {
		const registrationError = new Error('delayed compatibility registration refresh failed')
		const registrationStarted = createDeferred()
		const releaseRegistration = createDeferred()
		const websiteAccess: WebsiteAccessArray = [{
			website: { websiteOrigin: 'concurrent.test', title: 'Before refresh', icon: undefined },
			addressAccess: [],
			access: true,
			interceptorDisabled: false,
			declarativeNetRequestBlockMode: 'disabled',
		}]
		const { getStorageState } = installBrowserMock({
			metamaskCompatibilityMode: false,
			registerErrors: [registrationError],
			registerWait: releaseRegistration.promise,
			onRegister: () => registrationStarted.resolve(),
			registeredContentScriptIds: ['inpage', 'inpage2'],
			websiteAccess,
		})
		const { setMetamaskCompatibilityMode } = await import('../../app/ts/background/metamaskCompatibilityMode.js')
		const { updateWebsiteAccess } = await import('../../app/ts/background/settings.js')

		await withSilencedConsole(async () => {
			const compatibilityUpdate = setMetamaskCompatibilityMode(new Map(), true)
			await registrationStarted.promise
			const newerAccessUpdate = updateWebsiteAccess((previousWebsiteAccess) => previousWebsiteAccess.map((entry) => ({
				...entry,
				website: { ...entry.website, title: 'Updated while refresh was pending' },
				access: false,
			})))
			await newerAccessUpdate
			releaseRegistration.resolve()
			await compatibilityUpdate
		})

		assert.equal(getStorageState().metamaskCompatibilityMode, true)
		assert.deepEqual(getStorageState().websiteAccess, [{ ...websiteAccess[0], website: { ...websiteAccess[0]?.website, title: 'Updated while refresh was pending' }, access: false }])
	})

	test('serializes overlapping compatibility refreshes so storage and runtime agree', async () => {
		const registrationStarted = createDeferred()
		const releaseRegistration = createDeferred()
		const { getRegisteredContentScripts, getReloadedTabs, getStorageState } = installBrowserMock({
			metamaskCompatibilityMode: false,
			registerWait: releaseRegistration.promise,
			onRegister: () => registrationStarted.resolve(),
			registeredContentScriptIds: ['inpage', 'inpage2'],
		})
		const { setMetamaskCompatibilityMode } = await import('../../app/ts/background/metamaskCompatibilityMode.js')

		const enableCompatibility = setMetamaskCompatibilityMode(new Map([[42, { connections: {} }]]), true)
		await registrationStarted.promise
		const disableCompatibility = setMetamaskCompatibilityMode(new Map([[42, { connections: {} }]]), false)
		releaseRegistration.resolve()
		await Promise.all([enableCompatibility, disableCompatibility])

		assert.equal(getStorageState().metamaskCompatibilityMode, false)
		assert.deepEqual(getRegisteredContentScripts().find(({ id }) => id === 'inpage')?.js, ['/inpage/js/inpage.js'])
		assert.deepEqual(getReloadedTabs(), [42, 42])
	})

	test('serializes a delayed startup snapshot before a newer compatibility update', async () => {
		const releaseStartupReads = createDeferred()
		const startupReadsStarted = createDeferred()
		let storageGetCalls = 0
		const { getRegisteredContentScripts, getStorageState } = installBrowserMock({
			metamaskCompatibilityMode: false,
			registeredContentScriptIds: ['inpage', 'inpage2'],
			storageGetWaits: [releaseStartupReads.promise, releaseStartupReads.promise],
			onStorageGet: () => {
				storageGetCalls++
				if (storageGetCalls === 2) startupReadsStarted.resolve()
			},
		})
		const { refreshContentScriptInjectionStrategy } = await import('../../app/ts/background/contentScriptInjectionStrategy.js')
		const { setMetamaskCompatibilityMode } = await import('../../app/ts/background/metamaskCompatibilityMode.js')

		const startupRefresh = refreshContentScriptInjectionStrategy()
		await startupReadsStarted.promise
		const compatibilityUpdate = setMetamaskCompatibilityMode(new Map(), true)
		releaseStartupReads.resolve()
		await Promise.all([startupRefresh, compatibilityUpdate])

		assert.equal(getStorageState().metamaskCompatibilityMode, true)
		assert.deepEqual(getRegisteredContentScripts().find(({ id }) => id === 'inpage')?.js, ['/inpage/js/inpage-metamask-compatibility.js'])
	})

	test('settings import remains saved when its best-effort registration refresh fails', async () => {
		const registrationError = new Error('delayed imported registration refresh failed')
		const registrationStarted = createDeferred()
		const releaseRegistration = createDeferred()
		const { getRegisteredContentScripts, getStorageState } = installBrowserMock({
			metamaskCompatibilityMode: false,
			registerErrors: [registrationError],
			registerWait: releaseRegistration.promise,
			onRegister: () => registrationStarted.resolve(),
			registeredContentScriptIds: ['inpage', 'inpage2'],
		})
		const { updateAllContentScriptConfigurationAfterSettingsImport } = await import('../../app/ts/background/contentScriptInjectionStrategy.js')
		const { persistMetamaskCompatibilityMode } = await import('../../app/ts/background/settings.js')
		const { setMetamaskCompatibilityMode } = await import('../../app/ts/background/metamaskCompatibilityMode.js')

		await withSilencedConsole(async () => {
			const settingsImport = updateAllContentScriptConfigurationAfterSettingsImport(
				new Map(),
				async () => await persistMetamaskCompatibilityMode(true),
			)
			await registrationStarted.promise
			const queuedCompatibilityUpdate = setMetamaskCompatibilityMode(new Map(), true)
			releaseRegistration.resolve()
			await settingsImport
			await queuedCompatibilityUpdate
		})

		assert.equal(getStorageState().metamaskCompatibilityMode, true)
		assert.deepEqual(getRegisteredContentScripts().find(({ id }) => id === 'inpage')?.js, ['/inpage/js/inpage.js'])
	})

	test('queued disabled-site update reconciles registration after a best-effort import refresh failure', async () => {
		const registrationError = new Error('delayed imported registration refresh failed')
		const registrationStarted = createDeferred()
		const releaseRegistration = createDeferred()
		const { getRegisteredContentScripts, getStorageState } = installBrowserMock({
			metamaskCompatibilityMode: false,
			registerErrors: [registrationError],
			registerWait: releaseRegistration.promise,
			onRegister: () => registrationStarted.resolve(),
			registeredContentScriptIds: ['inpage', 'inpage2'],
			websiteAccess: [],
		})
		const { updateAllContentScriptConfigurationAfterSettingsImport } = await import('../../app/ts/background/contentScriptInjectionStrategy.js')
		const { persistMetamaskCompatibilityMode } = await import('../../app/ts/background/settings.js')
		const { tryUpdateWebsiteAccessAndContentScriptInjectionStrategy } = await import('../../app/ts/background/websiteAccessUpdating.js')

		await withSilencedConsole(async () => {
			const settingsImport = updateAllContentScriptConfigurationAfterSettingsImport(
				new Map(),
				async () => await persistMetamaskCompatibilityMode(true),
			)
			await registrationStarted.promise
			const queuedWebsiteAccessUpdate = tryUpdateWebsiteAccessAndContentScriptInjectionStrategy(new Map(), () => disabledWebsiteAccess)
			releaseRegistration.resolve()
			await settingsImport
			await queuedWebsiteAccessUpdate
		})

		assert.deepEqual(getStorageState().websiteAccess, disabledWebsiteAccess)
		assert.deepEqual(getRegisteredContentScripts().find(({ id }) => id === 'inpage')?.excludeMatches, ['http://disabled.test:80/*', 'https://disabled.test:443/*'])
	})

	test('website access changes use the shared injection refresh and connected-tab reload coordinator', async () => {
		const { getRegisteredContentScripts, getReloadedTabs, getScriptingOperations } = installBrowserMock({
			registeredContentScriptIds: ['inpage', 'inpage2'],
			websiteAccess: disabledWebsiteAccess,
		})
		const { tryUpdateWebsiteAccessAndContentScriptInjectionStrategy } = await import('../../app/ts/background/websiteAccessUpdating.js')

		await tryUpdateWebsiteAccessAndContentScriptInjectionStrategy(new Map([[42, { connections: {} }]]), () => [])

		assert.deepEqual(getScriptingOperations(), ['update'])
		assert.equal(getRegisteredContentScripts().every(({ excludeMatches }) => excludeMatches?.length === 0), true)
		assert.deepEqual(getReloadedTabs(), [42])
	})

	test('website access changes roll back and skip connected-tab reload when manifest v3 registration refresh fails', async () => {
		const registrationError = new Error('website access registration refresh failed')
		const { getReloadedTabs, getStorageState } = installBrowserMock({
			registeredContentScriptIds: ['inpage', 'inpage2'],
			updateError: registrationError,
			websiteAccess: disabledWebsiteAccess,
		})
		const { tryUpdateWebsiteAccessAndContentScriptInjectionStrategy } = await import('../../app/ts/background/websiteAccessUpdating.js')
		const { getLatestUnexpectedError } = await loadModules()

		await withSilencedConsole(async () => await tryUpdateWebsiteAccessAndContentScriptInjectionStrategy(new Map([[42, { connections: {} }]]), () => []))

		assert.deepEqual(getReloadedTabs(), [])
		assert.deepEqual(getStorageState().websiteAccess, disabledWebsiteAccess)
		assert.equal((await getLatestUnexpectedError())?.data.message, registrationError.message)
		assert.equal((await getLatestUnexpectedError())?.data.code, 'website_access_content_script_refresh_failed')
	})

	test('a website access update whose own storage write fails returns the failure unreported', async () => {
		installBrowserMock({ registeredContentScriptIds: ['inpage', 'inpage2'], websiteAccess: disabledWebsiteAccess })
		const { tryUpdateContentScriptInjectionSitesAndReloadTabsIfChanged } = await import('../../app/ts/background/contentScriptInjectionStrategy.js')
		const { getInterceptorErrorDiagnostics } = await loadModules()
		const storageWriteError = new Error('website access could not be stored')

		assert.deepEqual(await tryUpdateContentScriptInjectionSitesAndReloadTabsIfChanged(new Map(), () => [], async () => { throw storageWriteError }), { status: 'failed', storage: 'not-written', reload: 'not-needed', error: storageWriteError })

		assert.deepEqual(await getInterceptorErrorDiagnostics(), [])
	})

	test('website access rollback restores every transaction field while preserving concurrent metadata', async () => {
		const registrationError = new Error('delayed website access registration refresh failed')
		const previousWebsiteAccess: WebsiteAccessArray = [{
			website: { websiteOrigin: 'rollback.test', title: 'Before transaction', icon: undefined },
			addressAccess: [],
			access: true,
			interceptorDisabled: true,
			declarativeNetRequestBlockMode: 'disabled',
		}]
		const { getStorageState } = installBrowserMock({ websiteAccess: previousWebsiteAccess })
		const { updateWebsiteAccess } = await import('../../app/ts/background/settings.js')
		const { tryWebsiteAccessRollback } = await import('../../app/ts/background/settingsTransactions.js')

		await withSilencedConsole(async () => {
			await assertRolledBack(tryWebsiteAccessRollback(
				(entries) => entries.map((entry) => ({
					...entry,
					website: { ...entry.website, title: 'Transaction title' },
					addressAccess: [{ address: 0x2222222222222222222222222222222222222222n, access: false }],
					access: false,
					interceptorDisabled: false,
					declarativeNetRequestBlockMode: 'block-all',
				})),
				async () => {
					await updateWebsiteAccess((entries) => entries.map((entry) => ({ ...entry, website: { ...entry.website, title: 'Concurrent title' } })))
					throw registrationError
				},
			), registrationError)
		})

		assert.deepEqual(getStorageState().websiteAccess, [{ ...previousWebsiteAccess[0], website: { ...previousWebsiteAccess[0]?.website, title: 'Concurrent title' } }])
	})

	test('website access rollback strips the fields of an entry it created that a concurrent writer kept editing', async () => {
		const registrationError = new Error('registration failed after creating an entry')
		const { getStorageState } = installBrowserMock({ websiteAccess: [] })
		const { updateWebsiteAccess } = await import('../../app/ts/background/settings.js')
		const { tryWebsiteAccessRollback } = await import('../../app/ts/background/settingsTransactions.js')

		await withSilencedConsole(async () => {
			await assertRolledBack(tryWebsiteAccessRollback(
				() => [{
					website: { websiteOrigin: 'created.test', title: 'Transaction title', icon: undefined },
					addressAccess: [{ address: 0x2222222222222222222222222222222222222222n, access: true }],
					access: true,
					interceptorDisabled: true,
					declarativeNetRequestBlockMode: 'block-all',
				}],
				async () => {
					await updateWebsiteAccess((entries) => entries.map((entry) => ({ ...entry, website: { ...entry.website, title: 'Concurrent title' } })))
					throw registrationError
				},
			), registrationError)
		})

		// Browser storage is JSON, so fields rolled back to undefined are absent once persisted.
		assert.deepStrictEqual(JSON.parse(JSON.stringify(getStorageState().websiteAccess)), [{ website: { websiteOrigin: 'created.test', title: 'Concurrent title' } }])
	})

	test('website access rollback snapshots after an already-running ordinary update', async () => {
		const ordinaryUpdateStarted = createDeferred()
		const releaseOrdinaryUpdate = createDeferred()
		const previousWebsiteAccess: WebsiteAccessArray = [{
			website: { websiteOrigin: 'queued-before.test', title: 'Before updates', icon: undefined },
			addressAccess: [],
			access: true,
			interceptorDisabled: false,
			declarativeNetRequestBlockMode: 'disabled',
		}]
		const { getStorageState } = installBrowserMock({
			websiteAccess: previousWebsiteAccess,
			storageGetWaits: [releaseOrdinaryUpdate.promise],
			onStorageGet: () => ordinaryUpdateStarted.resolve(),
		})
		const { updateWebsiteAccess } = await import('../../app/ts/background/settings.js')
		const { tryWebsiteAccessRollback } = await import('../../app/ts/background/settingsTransactions.js')
		const registrationError = new Error('registration failed after queued update')

		const ordinaryUpdate = updateWebsiteAccess((entries) => entries.map((entry) => ({ ...entry, website: { ...entry.website, title: 'Ordinary update' }, access: false })))
		await ordinaryUpdateStarted.promise
		const failedTransaction = tryWebsiteAccessRollback(
			(entries) => entries.map((entry) => ({ ...entry, interceptorDisabled: true })),
			async () => { throw registrationError },
		)
		releaseOrdinaryUpdate.resolve()
		await ordinaryUpdate
		await withSilencedConsole(async () => await assertRolledBack(failedTransaction, registrationError))

		assert.deepEqual(getStorageState().websiteAccess, [{ ...previousWebsiteAccess[0], website: { ...previousWebsiteAccess[0]?.website, title: 'Ordinary update' }, access: false }])
	})

	test('disabling the Interceptor preserves stored website metadata', async () => {
		const storedWebsiteAccess: WebsiteAccessArray = [{
			...disabledWebsiteAccess[0],
			website: { websiteOrigin: 'disabled.test', title: 'Stored website title', icon: 'data:image/png;base64,c3RvcmVk' },
			interceptorDisabled: false,
		}]
		const { getStorageState } = installBrowserMock({ registeredContentScriptIds: ['inpage', 'inpage2'], websiteAccess: storedWebsiteAccess })
		const { tryUpdateWebsiteAccessAndContentScriptInjectionStrategy } = await import('../../app/ts/background/websiteAccessUpdating.js')
		const { withInterceptorDisabledForWebsite } = await import('../../app/ts/background/websiteAccessMutations.js')

		const outcome = await tryUpdateWebsiteAccessAndContentScriptInjectionStrategy(new Map(), withInterceptorDisabledForWebsite({ websiteOrigin: 'disabled.test', title: undefined, icon: undefined }, true))
		assert.equal(outcome.status, 'completed')

		assert.deepEqual(getStorageState().websiteAccess, [{ ...storedWebsiteAccess[0], interceptorDisabled: true }])
	})

	test('exposes every manifest v3 main-world script to Chromium', () => {
		const webAccessibleResources = getManifestV3WebAccessibleResources()
		for (const metamaskCompatibilityMode of [false, true]) {
			for (const scriptPath of getPageWorldScriptPaths(metamaskCompatibilityMode)) assert.equal(webAccessibleResources.includes(scriptPath), true)
		}
	})

	test('excludes a disabled site on its exact host and port, not on its subdomains or other ports', async () => {
		installBrowserMock()
		const { getManifestV3ExcludeMatches } = await loadModules()

		// Each pattern names its port, because a pattern without one would match every port of the host, and its host has no *. prefix, which would match every subdomain.
		assert.deepEqual(getManifestV3ExcludeMatches(['example.com']), ['http://example.com:80/*', 'https://example.com:443/*'])
		assert.deepEqual(getManifestV3ExcludeMatches(['app.example.com:8080']), ['http://app.example.com:8080/*', 'https://app.example.com:8080/*'])
		// A URL never shows its scheme's default port, so these stored origins can only come from the other scheme's URL.
		assert.deepEqual(getManifestV3ExcludeMatches(['example.com:80']), ['https://example.com:80/*'])
		assert.deepEqual(getManifestV3ExcludeMatches(['example.com:443']), ['http://example.com:443/*'])
		assert.deepEqual(getManifestV3ExcludeMatches(['http://plain.example', 'https://secure.example:8443']), ['http://plain.example:80/*', 'https://secure.example:8443/*'])
	})

	test('excludes exactly the URLs that getHostWithPort gives the disabled origin', async () => {
		installBrowserMock()
		const { getManifestV3ExcludeMatches } = await loadModules()
		const { getHostWithPort } = await import('../../app/ts/utils/requests.js')
		// Chromium matches a pattern with a port against the URL's scheme, exact host and effective port.
		const isMatchedBy = (pattern: string, url: string) => {
			const { protocol, hostname, port } = new URL(url)
			const effectivePort = port === '' ? (protocol === 'https:' ? '443' : '80') : port
			return pattern === `${ protocol }//${ hostname }:${ effectivePort }/*`
		}
		const urls = ['http://example.com/', 'https://example.com/path', 'https://example.com:80/', 'http://example.com:443/', 'http://example.com:8080/', 'https://app.example.com/', 'http://[::1]:8545/']
		for (const disabledUrl of urls) {
			const excludeMatches = getManifestV3ExcludeMatches([getHostWithPort(disabledUrl)])
			for (const url of urls) {
				assert.equal(excludeMatches.some((pattern) => isMatchedBy(pattern, url)), getHostWithPort(url) === getHostWithPort(disabledUrl), `${ url } with ${ disabledUrl } disabled`)
			}
		}
		// getHostWithPort never produces these, so no page has them as its origin.
		assert.deepEqual(getManifestV3ExcludeMatches(['Example.com', 'example.com:']), [])
	})

	test('skips stored hosts with a * instead of turning them into wildcard or invalid patterns', async () => {
		installBrowserMock()
		const { getManifestV3ExcludeMatches } = await loadModules()

		assert.deepEqual(getManifestV3ExcludeMatches([
			'*.example.com',
			'https://*.secure.example',
			'foo*bar.example',
			'%2A.encoded.example',
			'example.com',
		]), ['http://example.com:80/*', 'https://example.com:443/*'])
	})

	test('registers the page-world provider artifact for the active MetaMask compatibility mode', async () => {
		for (const metamaskCompatibilityMode of [false, true]) {
			const { getRegisteredContentScripts } = installBrowserMock({ metamaskCompatibilityMode })
			const { updateContentScriptInjectionStrategyManifestV3 } = await loadModules()

			await updateContentScriptInjectionStrategyManifestV3()

			const mainWorldRegistration = getRegisteredContentScripts().find((registration) => registration.id === 'inpage')
			assert.deepEqual(mainWorldRegistration?.js, [metamaskCompatibilityMode ? '/inpage/js/inpage-metamask-compatibility.js' : '/inpage/js/inpage.js'])
		}
	})

	test('replaces an existing main-world registration when compatibility mode changes its script files', async () => {
		const isolatedWorldScriptFiles = ['/vendor/webextension-polyfill/dist/browser-polyfill.js', '/inpage/js/listenContentScript.js', '/inpage/js/listenContentScriptBootstrap.js']
		const { getRegisteredContentScripts, getScriptingOperations, getUnregisteredContentScriptIdBatches } = installBrowserMock({
			metamaskCompatibilityMode: true,
			registeredContentScripts: [
				{ id: 'inpage', js: ['/inpage/js/inpage.js'] },
				{ id: 'inpage2', js: isolatedWorldScriptFiles },
			],
		})
		const { updateContentScriptInjectionStrategyManifestV3 } = await loadModules()

		await updateContentScriptInjectionStrategyManifestV3()

		assert.deepEqual(getUnregisteredContentScriptIdBatches(), [['inpage']])
		assert.deepEqual(getScriptingOperations(), ['unregister', 'register', 'update'])
		assert.deepEqual(getRegisteredContentScripts().find(({ id }) => id === 'inpage')?.js, ['/inpage/js/inpage-metamask-compatibility.js'])
	})

	test('restores the previous main-world registration and skips tab reload when replacement fails', async () => {
		const registrationError = new Error('replacement registration failed')
		const previousMainWorldRegistration = { id: 'inpage', js: ['/inpage/js/inpage.js'] }
		const { getRegisteredContentScripts, getReloadedTabs, getScriptingOperations, sentMessages } = installBrowserMock({
			metamaskCompatibilityMode: true,
			registerErrors: [registrationError],
			registeredContentScripts: [
				previousMainWorldRegistration,
				{ id: 'inpage2', js: ['/vendor/webextension-polyfill/dist/browser-polyfill.js', '/inpage/js/listenContentScript.js', '/inpage/js/listenContentScriptBootstrap.js'] },
			],
		})
		const { updateContentScriptInjectionStrategyManifestV3, getLatestUnexpectedError } = await loadModules()

		await withSilencedConsole(async () => await assert.rejects(updateContentScriptInjectionStrategyManifestV3(), registrationError))

		assert.deepEqual(getScriptingOperations(), ['unregister', 'register', 'unregister', 'register'])
		assert.deepEqual(getRegisteredContentScripts().find(({ id }) => id === 'inpage'), previousMainWorldRegistration)
		assert.deepEqual(getReloadedTabs(), [])
		assert.equal(await getLatestUnexpectedError(), undefined)
		assert.equal(sentMessages.some(({ method }) => method === 'popup_UnexpectedErrorOccured'), false)
	})

	test('registers the manifest v2 scripts for the active compatibility mode at document_start and exposes them to Firefox', async () => {
		for (const metamaskCompatibilityMode of [false, true]) {
			const { getManifestV2Registrations } = installBrowserMock({ manifestVersion: 2, metamaskCompatibilityMode })
			const { refreshContentScriptInjectionStrategy } = await loadModules()

			await refreshContentScriptInjectionStrategy()

			const [registration] = getManifestV2Registrations()
			assert.equal(getManifestV2Registrations().length, 1)
			assert.equal(registration?.runAt, 'document_start')
			assert.deepEqual(registration?.matches, ['file://*/*', 'http://*/*', 'https://*/*'])
			assert.equal(registration?.allFrames, true)
			assert.equal(registration?.matchAboutBlank, true)
			assert.deepEqual(registration?.js?.slice(1), [
				{ file: '/vendor/webextension-polyfill/dist/browser-polyfill.js' },
				{ file: '/inpage/js/listenContentScript.js' },
				{ file: metamaskCompatibilityMode ? '/inpage/js/document_start-metamask-compatibility.js' : '/inpage/js/document_start.js' },
			])
		}
		const configuredInjectedFiles = [false, true].flatMap((metamaskCompatibilityMode) => getManifestV2IsolatedWorldInjections(metamaskCompatibilityMode).map((injection) => injection.file))
		const configuredPageWorldScripts = [...getPageWorldScriptPaths(false), ...getPageWorldScriptPaths(true)]
		assert.deepEqual(getManifestV2WebAccessibleResources().sort(), [...new Set([...configuredInjectedFiles, ...configuredPageWorldScripts])].sort())
	})

	// Runs both registrations' own checks for a document and tells whether each one leaves it out. A frame without an address runs with the origin of the site that created it.
	async function getExclusions(disabledSites: readonly string[], { url, origin = new URL(url).origin, isTopLevel = true }: { readonly url: string, readonly origin?: string, readonly isTopLevel?: boolean }) {
		const { getManifestV2BridgeCheckCode, getManifestV2ProviderCode } = await loadModules()
		const createDocumentContext = () => {
			const self = { origin }
			return { location: new URL(url), self, top: isTopLevel ? self : {}, document: {} }
		}
		return [
			runInNewContext(`${ getManifestV2BridgeCheckCode(disabledSites, false) }; globalThis[Symbol.for('TheInterceptor.disabledForDocument')] === true`, createDocumentContext()),
			runInNewContext(`${ getManifestV2ProviderCode(disabledSites, 'globalThis.providerRan = true') }; globalThis.providerRan !== true`, createDocumentContext()),
		]
	}

	test('frames without an address follow the setting of the site that created them', async () => {
		installBrowserMock({ manifestVersion: 2 })
		for (const url of ['about:blank', 'about:srcdoc', 'blob:http://example.com:8080/id']) {
			const frame = { url, origin: 'http://example.com:8080', isTopLevel: false }
			assert.deepEqual(await getExclusions(['example.com:8080'], frame), [true, true], url)
			assert.deepEqual(await getExclusions(['example.com', 'other.test'], frame), [false, false], url)
		}
		// Such a frame hides its creator when it is sandboxed, so the registration leaves it out through its globs instead.
		assert.deepEqual(await getExclusions(['example.com'], { url: 'about:srcdoc', origin: 'null', isTopLevel: false }), [false, false])
	})

	test('a sandboxed frame with an address follows the setting of that address', async () => {
		installBrowserMock({ manifestVersion: 2 })
		const frame = { url: 'https://example.com/widget', origin: 'null', isTopLevel: false }
		assert.deepEqual(await getExclusions(['example.com'], frame), [true, true])
		assert.deepEqual(await getExclusions(['other.test'], frame), [false, false])
	})

	test('a tab that shows no site is left out, unlike a local file', async () => {
		installBrowserMock({ manifestVersion: 2 })
		assert.deepEqual(await getExclusions([], { url: 'about:blank', origin: 'null' }), [true, true])
		assert.deepEqual(await getExclusions([], { url: 'about:blank', origin: 'https://opener.test' }), [false, false])
		assert.deepEqual(await getExclusions([], { url: 'file:///home/user/page.html', origin: 'null' }), [false, false])
	})

	test('names the bare origin of each disabled site to leave out its sandboxed frames without an address', async () => {
		installBrowserMock({ manifestVersion: 2 })
		const { getManifestV2ExcludeGlobs } = await loadModules()
		assert.deepEqual(getManifestV2ExcludeGlobs(['example.com:8080', '[::1]:8545']), ['http://example.com:8080/', 'https://example.com:8080/', 'http://[::1]:8545/', 'https://[::1]:8545/'])
		// These would match other sites, or no site.
		assert.deepEqual(getManifestV2ExcludeGlobs(['', '*.example.com', 'exam?le.com', 'example.com/path']), [])
	})

	test('both manifest v2 registrations leave out exactly the documents whose host and port are disabled', async () => {
		installBrowserMock({ manifestVersion: 2 })
		const { getHostWithPort } = await import('../../app/ts/utils/requests.js')
		const urls = [
			'http://example.com/',
			'https://user:secret@example.com/path',
			'https://example.com:80/',
			'https://app.example.com/',
			'http://localhost:3000/',
			'http://user@localhost:3000/',
			'http://localhost:8545/x/@localhost:3000/',
			'http://localhost:8545/?next=http://localhost:3000/',
			'http://[::1]:8545/',
			'file:///home/user/page.html',
		]
		for (const disabledUrl of urls) {
			const disabledOrigin = getHostWithPort(disabledUrl)
			for (const url of urls) {
				const disabledSites = ['other.test', disabledOrigin]
				const [bridgeIsDisabled, providerIsDisabled] = await getExclusions(disabledSites, { url })
				assert.deepEqual([bridgeIsDisabled, providerIsDisabled], [getHostWithPort(url) === disabledOrigin, getHostWithPort(url) === disabledOrigin], `${ url } with ${ disabledOrigin } disabled`)
			}
		}
	})

	test('a website access change registers the new manifest v2 scripts before removing the previous ones', async () => {
		const { getManifestV2Registrations, getManifestV2RegistrationOperations, getReloadedTabs } = installBrowserMock({ manifestVersion: 2, websiteAccess: [] })
		const { getManifestV2BridgeCheckCode, refreshContentScriptInjectionStrategy } = await loadModules()
		const { tryUpdateWebsiteAccessAndContentScriptInjectionStrategy } = await import('../../app/ts/background/websiteAccessUpdating.js')
		await refreshContentScriptInjectionStrategy()
		const operationsBeforeChange = getManifestV2RegistrationOperations().length

		await tryUpdateWebsiteAccessAndContentScriptInjectionStrategy(new Map([[42, { connections: {} }]]), () => disabledWebsiteAccess)

		assert.deepEqual(getManifestV2RegistrationOperations().slice(operationsBeforeChange), ['register', 'unregister'])
		assert.deepEqual(getManifestV2Registrations().map(({ js }) => js?.[0]), [{ code: getManifestV2BridgeCheckCode(['disabled.test'], false) }])
		assert.deepEqual(getReloadedTabs(), [42])
	})

	test('a failed manifest v2 registration keeps the previous one and rolls back the website access change', async () => {
		const { failNextManifestV2Operation, getManifestV2Registrations, getReloadedTabs, getStorageState } = installBrowserMock({ manifestVersion: 2, websiteAccess: disabledWebsiteAccess })
		const { getLatestUnexpectedError, refreshContentScriptInjectionStrategy } = await loadModules()
		const { tryUpdateWebsiteAccessAndContentScriptInjectionStrategy } = await import('../../app/ts/background/websiteAccessUpdating.js')
		await refreshContentScriptInjectionStrategy()
		const registrationsBeforeChange = getManifestV2Registrations()
		const enableSite = async () => await tryUpdateWebsiteAccessAndContentScriptInjectionStrategy(new Map([[42, { connections: {} }]]), () => [])

		failNextManifestV2Operation('register')
		await withSilencedConsole(enableSite)

		assert.deepEqual(getManifestV2Registrations(), registrationsBeforeChange)
		assert.deepEqual(getStorageState().websiteAccess, disabledWebsiteAccess)
		assert.deepEqual(getReloadedTabs(), [])
		assert.equal((await getLatestUnexpectedError())?.data.message, 'register failed')
		assert.equal((await getLatestUnexpectedError())?.data.code, 'website_access_content_script_refresh_failed')

		// The next change still knows the registration it has to replace.
		await enableSite()
		assert.equal(getManifestV2Registrations().length, 1)
		assert.notDeepEqual(getManifestV2Registrations(), registrationsBeforeChange)
	})

	test('a failure while removing the previous manifest v2 registration is reported and keeps the replacement', async () => {
		const { failNextManifestV2Operation, getManifestV2Registrations, getStorageState } = installBrowserMock({ manifestVersion: 2, websiteAccess: disabledWebsiteAccess })
		const { getInterceptorErrorDiagnostics, getManifestV2BridgeCheckCode, refreshContentScriptInjectionStrategy } = await loadModules()
		const { tryUpdateWebsiteAccessAndContentScriptInjectionStrategy } = await import('../../app/ts/background/websiteAccessUpdating.js')
		const getCheckCodes = () => getManifestV2Registrations().map(({ js }) => js?.[0])
		await refreshContentScriptInjectionStrategy()

		failNextManifestV2Operation('unregister')
		await withSilencedConsole(async () => await tryUpdateWebsiteAccessAndContentScriptInjectionStrategy(new Map(), () => []))

		assert.deepEqual(getStorageState().websiteAccess, [])
		assert.deepEqual(getCheckCodes(), [{ code: getManifestV2BridgeCheckCode([], false) }])
		assert.deepEqual((await getInterceptorErrorDiagnostics()).map(({ code }) => code), ['content_script_unregistration_failed'])

		await tryUpdateWebsiteAccessAndContentScriptInjectionStrategy(new Map(), () => disabledWebsiteAccess)
		assert.deepEqual(getCheckCodes(), [{ code: getManifestV2BridgeCheckCode(['disabled.test'], false) }])
		assert.equal((await getInterceptorErrorDiagnostics()).length, 1)
	})

	describe('manifest v2 in a Firefox that supports MAIN-world registrations', () => {
		const bridgeFiles = (metamaskCompatibilityMode: boolean) => getManifestV2IsolatedWorldInjections(metamaskCompatibilityMode).map(({ file }) => ({ file: `/${ file }` }))
		// Stands in for the extension's own files: the source of a file is its URL in a comment, so the tests can tell which provider was registered.
		const restorer = createPerTestRestorer()
		let failNextFileRead = false
		beforeEach(() => {
			failNextFileRead = false
			restorer.restoreAfterTest(replaceGlobal('fetch', async (url: string) => {
				if (!failNextFileRead) return new Response(`/* ${ url } */`)
				failNextFileRead = false
				return new Response('', { status: 404 })
			}))
		})
		const providerSource = (metamaskCompatibilityMode: boolean) => `/* moz-extension://test/${ getPageWorldScriptPaths(metamaskCompatibilityMode)[0] } */`
		const getExpectedScripts = async (disabledSites: readonly string[], metamaskCompatibilityMode = false) => {
			const { getManifestV2BridgeCheckCode, getManifestV2ProviderCode } = await loadModules()
			return [
				{ world: undefined, js: [{ code: getManifestV2BridgeCheckCode(disabledSites, true) }, ...bridgeFiles(metamaskCompatibilityMode)] },
				{ world: 'MAIN', js: [{ code: getManifestV2ProviderCode(disabledSites, providerSource(metamaskCompatibilityMode)) }] },
			]
		}
		const getScripts = (registrations: readonly ManifestV2ContentScriptOptions[]) => registrations.map(({ world, js }) => ({ world, js }))

		test('registers the bridge and the provider separately, in every frame at document_start', async () => {
			const { getManifestV2Registrations } = installBrowserMock({ manifestVersion: 2, firefoxSupportsMainWorld: true, websiteAccess: disabledWebsiteAccess })
			await (await loadModules()).refreshContentScriptInjectionStrategy()

			assert.deepEqual(getScripts(getManifestV2Registrations()), await getExpectedScripts(['disabled.test']))
			for (const { matches, excludeGlobs, runAt, allFrames, matchOriginAsFallback } of getManifestV2Registrations()) {
				assert.deepEqual({ matches, excludeGlobs, runAt, allFrames, matchOriginAsFallback }, { matches: ['file://*/*', 'http://*/*', 'https://*/*'], excludeGlobs: ['http://disabled.test/', 'https://disabled.test/'], runAt: 'document_start', allFrames: true, matchOriginAsFallback: true })
			}
		})

		test('a compatibility mode change replaces both registrations with the scripts of the new mode', async () => {
			const { getManifestV2Registrations } = installBrowserMock({ manifestVersion: 2, firefoxSupportsMainWorld: true, metamaskCompatibilityMode: false })
			await (await loadModules()).refreshContentScriptInjectionStrategy()
			const { setMetamaskCompatibilityMode } = await import('../../app/ts/background/metamaskCompatibilityMode.js')
			for (const metamaskCompatibilityMode of [true, false]) {
				await setMetamaskCompatibilityMode(new Map(), metamaskCompatibilityMode)
				assert.deepEqual(getScripts(getManifestV2Registrations()), await getExpectedScripts([], metamaskCompatibilityMode))
			}
		})

		test('a change never leaves a moment without scripts, or with a provider but no bridge', async () => {
			const { getManifestV2RegistrationOperations } = installBrowserMock({ manifestVersion: 2, firefoxSupportsMainWorld: true, websiteAccess: [] })
			await (await loadModules()).refreshContentScriptInjectionStrategy()
			const operationsBeforeChange = getManifestV2RegistrationOperations().length
			const { tryUpdateWebsiteAccessAndContentScriptInjectionStrategy } = await import('../../app/ts/background/websiteAccessUpdating.js')
			await tryUpdateWebsiteAccessAndContentScriptInjectionStrategy(new Map(), () => disabledWebsiteAccess)

			assert.deepEqual(getManifestV2RegistrationOperations().slice(operationsBeforeChange), ['register', 'register MAIN', 'unregister MAIN', 'unregister'])
		})

		test('a failure of either registration keeps the previous pair and rolls back the website access change', async () => {
			for (const failingOperation of ['register', 'register MAIN'] as const) {
				const { failNextManifestV2Operation, getManifestV2Registrations, getReloadedTabs, getStorageState } = installBrowserMock({ manifestVersion: 2, firefoxSupportsMainWorld: true, websiteAccess: disabledWebsiteAccess })
				const { getInterceptorErrorDiagnostics, refreshContentScriptInjectionStrategy } = await loadModules()
				await refreshContentScriptInjectionStrategy()
				const registrationsBeforeChange = getManifestV2Registrations()
				const { tryUpdateWebsiteAccessAndContentScriptInjectionStrategy } = await import('../../app/ts/background/websiteAccessUpdating.js')
				const enableSite = async () => await tryUpdateWebsiteAccessAndContentScriptInjectionStrategy(new Map([[42, { connections: {} }]]), () => [])

				failNextManifestV2Operation(failingOperation)
				await withSilencedConsole(enableSite)

				assert.deepEqual(getManifestV2Registrations(), registrationsBeforeChange)
				assert.deepEqual(getStorageState().websiteAccess, disabledWebsiteAccess)
				assert.deepEqual(getReloadedTabs(), [])
				assert.deepEqual((await getInterceptorErrorDiagnostics()).map(({ code }) => code), ['website_access_content_script_refresh_failed'])

				await enableSite()
				assert.deepEqual(getScripts(getManifestV2Registrations()), await getExpectedScripts([]))
			}
		})

		test('a provider file that cannot be read keeps the previous pair untouched', async () => {
			const { getManifestV2RegistrationOperations } = installBrowserMock({ manifestVersion: 2, firefoxSupportsMainWorld: true })
			const { getInterceptorErrorDiagnostics, refreshContentScriptInjectionStrategy } = await loadModules()
			await refreshContentScriptInjectionStrategy()
			const operationsBeforeFailure = getManifestV2RegistrationOperations()
			failNextFileRead = true
			await withSilencedConsole(refreshContentScriptInjectionStrategy)

			assert.deepEqual(getManifestV2RegistrationOperations(), operationsBeforeFailure)
			assert.match((await getInterceptorErrorDiagnostics())[0]?.message ?? '', /Could not read the extension file/)
			// Drops the scheduled retry.
			await refreshContentScriptInjectionStrategy()
		})

		test('a provider registration that fails at startup leaves no lone bridge and is retried', async () => {
			const { failNextManifestV2Operation, getManifestV2Registrations } = installBrowserMock({ manifestVersion: 2, firefoxSupportsMainWorld: true })
			const { refreshContentScriptInjectionStrategy } = await loadModules()
			const timers = installManualTimers({ onlyDelayMs: 1_000 })
			try {
				failNextManifestV2Operation('register MAIN')
				await withSilencedConsole(refreshContentScriptInjectionStrategy)
				assert.deepEqual(getManifestV2Registrations(), [])

				assert.equal(timers.pendingCount(), 1)
				timers.runPending()
				await waitFor(() => getManifestV2Registrations().length === 2)
				assert.deepEqual(getScripts(getManifestV2Registrations()), await getExpectedScripts([]))
			} finally { timers.restore() }
		})

		test('a failed provider registration whose bridge cannot be rolled back cleanly reports both failures', async () => {
			const { failNextManifestV2Operation } = installBrowserMock({ manifestVersion: 2, firefoxSupportsMainWorld: true })
			const { getInterceptorErrorDiagnostics, refreshContentScriptInjectionStrategy } = await loadModules()
			failNextManifestV2Operation('register MAIN')
			failNextManifestV2Operation('unregister')
			await withSilencedConsole(refreshContentScriptInjectionStrategy)

			const diagnostics = await getInterceptorErrorDiagnostics()
			assert.equal(diagnostics.length, 1)
			assert.match(diagnostics[0]?.message ?? '', /register MAIN failed.*unregister failed/)
			// Drops the scheduled retry.
			await refreshContentScriptInjectionStrategy()
		})

		test('a failure while removing the previous provider is reported and still removes the previous bridge', async () => {
			const { failNextManifestV2Operation, getManifestV2Registrations } = installBrowserMock({ manifestVersion: 2, firefoxSupportsMainWorld: true })
			const { getInterceptorErrorDiagnostics, refreshContentScriptInjectionStrategy } = await loadModules()
			await refreshContentScriptInjectionStrategy()
			failNextManifestV2Operation('unregister MAIN')
			await withSilencedConsole(refreshContentScriptInjectionStrategy)

			assert.deepEqual(getScripts(getManifestV2Registrations()), await getExpectedScripts([]))
			assert.deepEqual((await getInterceptorErrorDiagnostics()).map(({ code }) => code), ['content_script_unregistration_failed'])
		})
	})

	test('a failed refresh is retried until the registration matches, without reloading tabs or reporting again', async () => {
		const disableSiteWithFailedRollback = async () => {
			const { tryUpdateContentScriptInjectionSitesAndReloadTabsIfChanged } = await import('../../app/ts/background/contentScriptInjectionStrategy.js')
			const { updateWebsiteAccess } = await import('../../app/ts/background/settings.js')
			await tryUpdateContentScriptInjectionSitesAndReloadTabsIfChanged(new Map(), () => disabledWebsiteAccess, async (update, afterUpdate) => {
				const websiteAccess = await updateWebsiteAccess(update)
				try {
					await afterUpdate(websiteAccess)
				} catch (error: unknown) {
					return { status: 'failed', storage: 'rollback-failed', error }
				}
				throw new Error('The refresh should have failed')
			})
		}
		const failingRefreshes = [
			async () => await (await loadModules()).refreshContentScriptInjectionStrategy(),
			async () => await (await import('../../app/ts/background/metamaskCompatibilityMode.js')).setMetamaskCompatibilityMode(new Map([[42, { connections: {} }]]), true),
			disableSiteWithFailedRollback,
		]
		for (const failingRefresh of failingRefreshes) {
			const { failNextManifestV2Operation, getManifestV2Registrations, getManifestV2RegistrationOperations, getReloadedTabs, getStorageState } = installBrowserMock({ manifestVersion: 2, metamaskCompatibilityMode: false, websiteAccess: [] })
			const { getInterceptorErrorDiagnostics, getManifestV2BridgeCheckCode, refreshContentScriptInjectionStrategy } = await loadModules()
			await refreshContentScriptInjectionStrategy()
			const timers = installManualTimers({ onlyDelayMs: 1_000 })
			const secondRetryTimers = installManualTimers({ onlyDelayMs: 2_000 })
			try {
				failNextManifestV2Operation('register')
				await withSilencedConsole(failingRefresh)
				assert.equal(timers.pendingCount(), 1)

				failNextManifestV2Operation('register')
				timers.runPending()
				await waitFor(() => secondRetryTimers.pendingCount() === 1)
				const operationsBeforeRepair = getManifestV2RegistrationOperations().length
				secondRetryTimers.runPending()
				await waitFor(() => getManifestV2RegistrationOperations().length === operationsBeforeRepair + 2)
				const registrationsAfterRetry = getManifestV2Registrations()
				// Registration updates are serialized, so this returns only after the retry has finished.
				await refreshContentScriptInjectionStrategy()

				const compatibilityMode = getStorageState().metamaskCompatibilityMode === true
				const disabledSites = failingRefresh === disableSiteWithFailedRollback ? ['disabled.test'] : []
				assert.deepEqual(registrationsAfterRetry.map(({ js }) => [js?.[0], js?.at(-1)]), [[
					{ code: getManifestV2BridgeCheckCode(disabledSites, false) },
					{ file: compatibilityMode ? '/inpage/js/document_start-metamask-compatibility.js' : '/inpage/js/document_start.js' },
				]])
				assert.equal(timers.pendingCount() + secondRetryTimers.pendingCount(), 0)
				assert.deepEqual(getReloadedTabs(), [])
				assert.equal((await getInterceptorErrorDiagnostics()).length, 1)
			} finally {
				secondRetryTimers.restore()
				timers.restore()
			}
		}
	})

	test('manifest v3 scripts that a failed website access change could neither update nor restore are registered again by the retry', async () => {
		const { getInterceptorErrorDiagnostics } = await loadModules()
		const { getRegisteredContentScripts, getStorageState } = installBrowserMock({ registeredContentScriptIds: ['inpage', 'obsolete-inpage'], registerErrors: [new Error('register failed'), new Error('restore failed')], websiteAccess: disabledWebsiteAccess })
		const { tryUpdateWebsiteAccessAndContentScriptInjectionStrategy } = await import('../../app/ts/background/websiteAccessUpdating.js')
		const timers = installManualTimers({ onlyDelayMs: 1_000 })
		try {
			await withSilencedConsole(async () => await tryUpdateWebsiteAccessAndContentScriptInjectionStrategy(new Map(), () => []))
			assert.deepEqual(getStorageState().websiteAccess, disabledWebsiteAccess)
			assert.deepEqual(getRegisteredContentScripts(), [])
			// Both failures reach the user as one report.
			const diagnostics = await getInterceptorErrorDiagnostics()
			assert.deepEqual(diagnostics.map(({ code }) => code), ['website_access_content_script_refresh_failed'])
			assert.match(diagnostics[0]?.message ?? '', /register failed.*restore failed/)

			assert.equal(timers.pendingCount(), 1)
			timers.runPending()
			await waitFor(() => getRegisteredContentScripts().length === 2)
			assert.deepEqual(getRegisteredContentScripts().map(({ excludeMatches }) => excludeMatches), [['http://disabled.test:80/*', 'https://disabled.test:443/*'], ['http://disabled.test:80/*', 'https://disabled.test:443/*']])
		} finally {
			timers.restore()
		}
	})

	test('startup refresh records manifest v3 registration failures as unexpected errors', async () => {
		const { sentMessages } = installBrowserMock({ registerError: new Error('registration failed') })
		const { refreshContentScriptInjectionStrategy, getLatestUnexpectedError } = await loadModules()

		await withSilencedConsole(async () => await refreshContentScriptInjectionStrategy())

		const latestUnexpectedError = await getLatestUnexpectedError()
		assert.equal(latestUnexpectedError?.data.message, 'registration failed')
		assert.equal(latestUnexpectedError?.data.code, 'content_script_registration_failed')
		assert.equal(sentMessages.at(-1)?.method, 'popup_UnexpectedErrorOccured')
	})

	test('one manifest v3 registration failure is reported exactly once on every refresh path', async () => {
		const refreshPaths = [
			{ code: 'content_script_registration_failed', run: async () => await (await import('../../app/ts/background/contentScriptInjectionStrategy.js')).refreshContentScriptInjectionStrategy() },
			{ code: 'website_access_content_script_refresh_failed', run: async () => await (await import('../../app/ts/background/websiteAccessUpdating.js')).tryUpdateWebsiteAccessAndContentScriptInjectionStrategy(new Map(), () => disabledWebsiteAccess) },
			{ code: 'page_world_provider_bootstrap_refresh_failed', run: async () => await (await import('../../app/ts/background/metamaskCompatibilityMode.js')).setMetamaskCompatibilityMode(new Map(), true) },
			{ code: 'settings_import_content_script_refresh_failed', run: async () => {
				const { updateAllContentScriptConfigurationAfterSettingsImport } = await import('../../app/ts/background/contentScriptInjectionStrategy.js')
				const { persistMetamaskCompatibilityMode } = await import('../../app/ts/background/settings.js')
				await updateAllContentScriptConfigurationAfterSettingsImport(new Map(), async () => await persistMetamaskCompatibilityMode(true))
			} },
		]
		for (const refreshPath of refreshPaths) {
			const registrationError = new Error(`registration failed on the ${ refreshPath.code } path`)
			const { sentMessages } = installBrowserMock({ metamaskCompatibilityMode: false, websiteAccess: [], registerError: registrationError })
			const { getInterceptorErrorDiagnostics } = await loadModules()

			await withSilencedConsole(refreshPath.run)

			const unexpectedErrorPopups = sentMessages.filter(({ method }) => method === 'popup_UnexpectedErrorOccured')
			assert.deepEqual(unexpectedErrorPopups.map(({ data }) => data?.code), [refreshPath.code])
			assert.deepEqual((await getInterceptorErrorDiagnostics()).map(({ code }) => code), [refreshPath.code])
		}
	})

	test('registers missing scripts, updates existing definitions, and then prunes obsolete registrations', async () => {
		const { getRegisteredContentScripts, getScriptingOperations, getUnregisteredContentScriptIdBatches } = installBrowserMock({ registeredContentScriptIds: ['inpage', 'obsolete-inpage'] })
		const { updateContentScriptInjectionStrategyManifestV3 } = await loadModules()

		await updateContentScriptInjectionStrategyManifestV3()

		assert.deepEqual(getRegisteredContentScripts().map(({ id }) => id).sort(), ['inpage', 'inpage2'])
		assert.equal(getRegisteredContentScripts().every(({ excludeMatches }) => excludeMatches?.length === 0), true)
		assert.deepEqual(getScriptingOperations(), ['register', 'update', 'unregister'])
		assert.deepEqual(getUnregisteredContentScriptIdBatches(), [['obsolete-inpage']])
	})

	test('restores existing and obsolete manifest v3 content scripts when an update fails', async () => {
		const { getRegisteredContentScripts, getScriptingOperations, getUnregisteredContentScriptIdBatches } = installBrowserMock({
			registeredContentScriptIds: ['inpage', 'inpage2', 'obsolete-inpage'],
			updateError: new Error('update failed'),
		})
		const { updateContentScriptInjectionStrategyManifestV3 } = await loadModules()

		await withSilencedConsole(async () => await assert.rejects(updateContentScriptInjectionStrategyManifestV3(), /update failed/))

		assert.deepEqual(getScriptingOperations(), ['update', 'unregister', 'register'])
		assert.deepEqual(getUnregisteredContentScriptIdBatches(), [['inpage', 'inpage2', 'obsolete-inpage']])
		assert.deepEqual(getRegisteredContentScripts().map(({ id }) => id).sort(), ['inpage', 'inpage2', 'obsolete-inpage'])
	})

	test('website transactions return their storage phase rather than inferring it from refresh callbacks', async () => {
		const { getStorageState } = installBrowserMock({ websiteAccess: disabledWebsiteAccess })
		const { tryWebsiteAccessRollback } = await import('../../app/ts/background/settingsTransactions.js')
		const refreshError = new Error('Registration failed after commit')
		const rolledBack = await tryWebsiteAccessRollback(() => [], async () => { throw refreshError })
		await assertRolledBack(Promise.resolve(rolledBack), refreshError)
		assert.deepEqual(rolledBack.committedChange, { previousWebsiteAccess: disabledWebsiteAccess, updatedWebsiteAccess: disabledWebsiteAccess })
		assert.deepEqual(getStorageState().websiteAccess, disabledWebsiteAccess)
		const committed = await tryWebsiteAccessRollback(() => [], async () => undefined)
		assert.deepEqual(committed, { status: 'completed', storage: 'written', websiteAccess: [], committedChange: { previousWebsiteAccess: disabledWebsiteAccess, updatedWebsiteAccess: [] } })
	})

	test('the configuration API returns an initial write failure with its storage phase', async () => {
		installBrowserMock({ websiteAccess: disabledWebsiteAccess })
		const { tryUpdateContentScriptInjectionSitesAndReloadTabsIfChanged } = await import('../../app/ts/background/contentScriptInjectionStrategy.js')
		const { tryWebsiteAccessRollback } = await import('../../app/ts/background/settingsTransactions.js')
		const writeError = new Error('Cannot commit website access')
		const originalSet = browser.storage.local.set
		browser.storage.local.set = async () => { throw writeError }
		try {
			assert.deepEqual(await tryUpdateContentScriptInjectionSitesAndReloadTabsIfChanged(new Map(), () => [], tryWebsiteAccessRollback), { status: 'failed', storage: 'not-written', reload: 'not-needed', error: writeError, transaction: { status: 'failed', storage: 'not-written', error: writeError } })
		} finally {
			browser.storage.local.set = originalSet
		}
	})
})
