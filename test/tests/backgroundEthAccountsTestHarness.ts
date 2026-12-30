// Shared setup for tests that drive the background script's website-connection, account-access and signer flows.
//
// Usage:
//   const installBackgroundBrowserMockForTest = createRestoringBrowserMockInstaller()  // once per file; settles background tasks and restores the globals after each test
//   const browserMock = installBackgroundBrowserMockForTest()                           // test/harness/browserMock.ts mock plus the background-specific helpers below
//   const { handleInterceptedRequest } = await loadModules()
//   const { port, messages } = createPort(socket.tabId)                // a website port whose posted messages are collected as PortMessage values
//   await waitForPortMessageCount(messages, 'accountsChanged', 1)
//
// For deferred values use Promise.withResolvers<T>().
import { afterEach } from 'bun:test'
import type { WebsiteTabConnections } from '../../app/ts/types/user-interface-types.js'
import { createSimulationServicesOwnerForServices, type SimulationServicesUpdateObserver, type SimulationServicesOwner } from '../../app/ts/simulation/serviceLifecycle.js'
import { EthereumJSONRpcRequestHandler } from '../../app/ts/simulation/services/EthereumJSONRpcRequestHandler.js'
import { EthereumClientService } from '../../app/ts/simulation/services/EthereumClientService.js'
import { TokenPriceService } from '../../app/ts/simulation/services/priceEstimator.js'
import type { RpcEntry } from '../../app/ts/types/rpc.js'
import type { PublishRpcConnectionStatus } from '../../app/ts/background/rpcSlowRequestTracking.js'
import { createGnosisSafeTx, gnosisSafeTxToTypedDataJson } from '../../app/ts/gnosisSafe/gnosisSafeCore.js'
import { EthereumJsonRpcRequest } from '../../app/ts/types/JsonRpc-types.js'
import { addressString } from '../../app/ts/utils/bigint.js'
import { flushMicrotasks, settleWithin, waitFor } from '../harness/async.js'
import { createMockPort, installBrowserMock as installSharedBrowserMock, type BrowserMock, type BrowserMockOptions, type MockTabSeed } from '../harness/browserMock.js'
import { replaceGlobal } from '../harness/globals.js'
import { createPerTestRestorer } from '../harness/perTest.js'
import { waitForBackgroundTasks } from './backgroundTasksTestHarness.js'

// The fields tests read from messages that the background posts to a website port; every other field is still present on the message object.
export type PortMessage = { bridgeRequestSettled?: unknown, walletSwitchRequestId?: unknown, type?: unknown, method?: unknown, result?: unknown, requestId?: unknown, error?: { code?: unknown, message?: unknown } }
export const noopPublishRpcConnectionStatus: PublishRpcConnectionStatus = async () => undefined

// Background modules keep dialog window ids between tests (the open access dialog, for example), so each mock creates tabs and windows from a fresh id range, like one long browser session that never reuses ids; otherwise closing an earlier test's dialog would close this test's new dialog. Tests assert relationships between ids, never fixed created ids.
const createdIdRangeSize = 1000
let createdIdRangeStart = 0
const reserveFreshDialogIds = () => {
	createdIdRangeStart += createdIdRangeSize
	return { tab: createdIdRangeStart, window: createdIdRangeStart }
}

// The website tabs that most background tests connect ports from. They are inactive, so tabs.query({ active: true }) still finds no current tab.
const defaultWebsiteTabs: readonly MockTabSeed[] = [{ id: 1 }, { id: 2 }]

export type BackgroundBrowserMockOptions = Omit<BrowserMockOptions, 'firstCreatedIds'> & {
	// Holds the first storage removal of chainChangeConfirmationPromise until releaseDeferredChainChangeRemoval() is called. Matches the legacy mock's option, which backgroundSignerLifecycle.test.ts needs before it can move to this mock.
	readonly deferFirstChainChangeRemoval?: boolean
}

export type BackgroundBrowserMock = BrowserMock & {
	// The same array as calls.runtimeSendMessage, under the name older tests use.
	readonly runtimeMessages: unknown[]
	readonly readStoredValue: (key: string) => unknown
	readonly waitForDeferredChainChangeRemoval: () => Promise<void>
	readonly releaseDeferredChainChangeRemoval: () => void
}

// Installs test/harness/browserMock.ts with the extension id and location origin that the background tests expect, configures optional chain-dialog storage deferral, and seeds defaultWebsiteTabs unless options.tabs lists the website tabs (a website port's tab must exist, or the background treats the website as closed). restore() puts back the previous browser, chrome and location globals.
export function installBackgroundBrowserMock({ deferFirstChainChangeRemoval = false, ...options }: BackgroundBrowserMockOptions = {}): BackgroundBrowserMock {
	const chainChangeRemovalStarted = Promise.withResolvers<void>()
	const chainChangeRemovalRelease = Promise.withResolvers<void>()
	let chainChangeRemovalDeferred = false
	const browserMock = installSharedBrowserMock({
		extensionId: 'test-extension',
		tabs: defaultWebsiteTabs,
		...options,
		firstCreatedIds: reserveFreshDialogIds(),
		handlers: {
			...options.handlers,
			beforeStorageRemove: async (area, keys) => {
				if (area === 'local' && deferFirstChainChangeRemoval && !chainChangeRemovalDeferred && keys.includes('chainChangeConfirmationPromise')) {
					chainChangeRemovalDeferred = true
					chainChangeRemovalStarted.resolve()
					await chainChangeRemovalRelease.promise
				}
				await options.handlers?.beforeStorageRemove?.(area, keys)
			},
		},
	})
	const restoreLocation = replaceGlobal('location', { origin: '' })

	return {
		...browserMock,
		runtimeMessages: browserMock.calls.runtimeSendMessage,
		readStoredValue: (key) => readStorageItem(browserMock, key),
		waitForDeferredChainChangeRemoval: async () => await chainChangeRemovalStarted.promise,
		releaseDeferredChainChangeRemoval: () => { chainChangeRemovalRelease.resolve() },
		restore: () => {
			restoreLocation()
			browserMock.restore()
		},
	}
}

// The background flavour of test/harness/perTest.ts createPerTestBrowserMockInstaller: call once at file or describe level, call the returned installer in each test, and the globals those mocks replaced are restored after the test, newest first.
export function createRestoringBrowserMockInstaller(): (options?: BackgroundBrowserMockOptions) => BackgroundBrowserMock {
	// Hooks run in registration order, so access prompts and refreshes a test started finish against its own mock before the restorer removes it.
	afterEach(waitForBackgroundTasks)
	return createPerTestRestorer().installForTest(installBackgroundBrowserMock)
}

// Reads one stored local-storage value, or undefined when the key is absent, like browser.storage.local.get(key)[key].
function readStorageItem(browserMock: Pick<BrowserMock, 'readStorage'>, key: string, area: 'local' | 'session' = 'local'): unknown {
	return new Map(Object.entries(browserMock.readStorage(area))).get(key)
}

// The previous browser mock and deferred helpers, kept until the background tests that still use them move to installBackgroundBrowserMock and Promise.withResolvers.
type Listener = () => void
type StorageGetKeys = string | string[] | Record<string, unknown> | null | undefined
type StorageHooks = {
	// Runs after a read has captured its result and before it resolves, so a hook can change storage while the reader still holds the old values.
	readonly afterGet?: (keys: StorageGetKeys) => Promise<void>
	// Runs before a write is applied, so a hook can pause a caller that is waiting on that write.
	readonly beforeSet?: (items: Record<string, unknown>) => Promise<void>
	// Runs after a write is applied and before it resolves, so a hook can expose the written values while withholding write completion.
	readonly afterSet?: (items: Record<string, unknown>) => Promise<void>
}

export function createDeferredSignal() {
	let resolveSignal = () => undefined
	const promise = new Promise<void>((resolve) => { resolveSignal = resolve })
	return { promise, resolve: () => resolveSignal() }
}

export function createDeferredValue<T>() {
	let resolveValue = (_value: T) => undefined
	const promise = new Promise<T>((resolve) => { resolveValue = resolve })
	return { promise, resolve: (value: T) => resolveValue(value) }
}

const requestsStorageKey = (keys: string | string[] | Record<string, unknown> | null | undefined, key: string) => {
	if (keys === undefined || keys === null) return true
	if (typeof keys === 'string') return keys === key
	if (Array.isArray(keys)) return keys.includes(key)
	return key in keys
}

// Legacy background stub; migrated tests use the restoring shared installer above.
export function installLegacyBackgroundBrowserMock({ deferFirstChainChangeRemoval = false, manifestVersion = 3, firstCurrentTabIdReadError }: { readonly deferFirstChainChangeRemoval?: boolean, readonly manifestVersion?: 2 | 3, readonly firstCurrentTabIdReadError?: Error } = {}) {
	const storageListeners = new Set<(changes: Record<string, { newValue?: unknown, oldValue?: unknown }>, area: string) => void>()
	const storageState: Record<string, unknown> = {}
	let storageHooks: StorageHooks = {}
	const runtimeMessages: unknown[] = []
	const removedWindowIds: number[] = []
	const chainChangeRemovalStarted = createDeferredSignal()
	const chainChangeRemovalRelease = createDeferredSignal()
	let chainChangeRemovalDeferred = false
	let currentTabIdReadFailed = false
	const reloadedTabIds: number[] = []
	const requestBlockingCalls = {
		declarativeNetRequestUpdates: 0,
		webRequestListenerAdds: 0,
		webRequestListenerRemovals: 0,
	}
	;(globalThis as typeof globalThis & { browser: typeof globalThis.browser }).browser = {
		runtime: {
			lastError: null,
			async sendMessage(message: unknown) {
				runtimeMessages.push(message)
				return undefined
			},
			getManifest: () => ({ manifest_version: manifestVersion }),
			onMessage: { addListener: (_listener: Listener) => undefined, removeListener: (_listener: Listener) => undefined },
			onConnect: { addListener: (_listener: Listener) => undefined, removeListener: (_listener: Listener) => undefined },
		},
		storage: {
			onChanged: { addListener: (listener: (changes: Record<string, { newValue?: unknown, oldValue?: unknown }>, area: string) => void) => storageListeners.add(listener), removeListener: (listener: (changes: Record<string, { newValue?: unknown, oldValue?: unknown }>, area: string) => void) => storageListeners.delete(listener) },
			local: {
				async get(keys?: StorageGetKeys) {
					if (firstCurrentTabIdReadError !== undefined && !currentTabIdReadFailed && requestsStorageKey(keys, 'currentTabId')) {
						currentTabIdReadFailed = true
						throw firstCurrentTabIdReadError
					}
					const readStorage = () => {
						if (keys === undefined || keys === null) return { ...storageState }
						if (Array.isArray(keys)) return Object.fromEntries(keys.filter((key) => key in storageState).map((key) => [key, storageState[key]]))
						if (typeof keys === 'string') return keys in storageState ? { [keys]: storageState[keys] } : {}
						return Object.fromEntries(Object.entries(keys).map(([key, defaultValue]) => [key, key in storageState ? storageState[key] : defaultValue]))
					}
					const result = readStorage()
					if (storageHooks.afterGet !== undefined) await storageHooks.afterGet(keys)
					return result
				},
				async set(items: Record<string, unknown>) {
					if (storageHooks.beforeSet !== undefined) await storageHooks.beforeSet(items)
					const changes = Object.fromEntries(Object.entries(items).map(([key, newValue]) => [key, { oldValue: storageState[key], newValue }]))
					Object.assign(storageState, items)
					for (const listener of storageListeners) listener(changes, 'local')
					if (storageHooks.afterSet !== undefined) await storageHooks.afterSet(items)
				},
				async remove(keys: string | string[]) {
					const keysToRemove = Array.isArray(keys) ? keys : [keys]
					if (deferFirstChainChangeRemoval && !chainChangeRemovalDeferred && keysToRemove.includes('chainChangeConfirmationPromise')) {
						chainChangeRemovalDeferred = true
						chainChangeRemovalStarted.resolve()
						await chainChangeRemovalRelease.promise
					}
					for (const key of keysToRemove) delete storageState[key]
				},
			},
		},
		tabs: {
			async query() { return [] },
			async create() { return { id: 2, active: true } },
			async get(tabId: number) { return { id: tabId, active: true, status: 'complete' as const } },
			async update() { return undefined },
			async reload(tabId: number) { reloadedTabIds.push(tabId) },
			async remove() { return undefined },
			onUpdated: { addListener: (_listener: Listener) => undefined, removeListener: (_listener: Listener) => undefined },
			onRemoved: { addListener: (_listener: Listener) => undefined, removeListener: (_listener: Listener) => undefined },
		},
		windows: {
			async create() { return { id: 2, focused: true } },
			async get(windowId: number) { return { id: windowId, focused: true } },
			async update() { return undefined },
			async remove(windowId: number) {
				removedWindowIds.push(windowId)
				return undefined
			},
			onRemoved: { addListener: (_listener: Listener) => undefined, removeListener: (_listener: Listener) => undefined },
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
		declarativeNetRequest: {
			async getDynamicRules() { return [] },
			async getSessionRules() { return [] },
			async updateDynamicRules() {
				requestBlockingCalls.declarativeNetRequestUpdates += 1
				return undefined
			},
			async updateSessionRules() {
				requestBlockingCalls.declarativeNetRequestUpdates += 1
				return undefined
			},
		},
		webRequest: {
			onBeforeRequest: {
				addListener() {
					requestBlockingCalls.webRequestListenerAdds += 1
				},
				removeListener() {
					requestBlockingCalls.webRequestListenerRemovals += 1
				},
			},
		},
	} as unknown as typeof globalThis.browser
	;(globalThis as typeof globalThis & { chrome: { runtime: { id: string } } }).chrome = { runtime: { id: 'test-extension' } }
	;(globalThis as typeof globalThis & { location: Location }).location = { origin: '' } as unknown as Location
	return {
		waitForDeferredChainChangeRemoval: async () => await chainChangeRemovalStarted.promise,
		releaseDeferredChainChangeRemoval: chainChangeRemovalRelease.resolve,
		requestBlockingCalls,
		runtimeMessages,
		reloadedTabIds,
		removedWindowIds,
		readStoredValue: (key: string) => storageState[key],
		setStorageHooks: (hooks: StorageHooks) => { storageHooks = hooks },
	}
}

export async function loadModules() {
	const safeApps = await import('../../app/ts/background/gnosisSafeAppsCompatibilityCoordinator.js')
	return {
		...await import('../../app/ts/background/accessManagement.js'),
		...await import('../../app/ts/background/requestBlocking.js'),
		...await import('../../app/ts/background/activeSettings.js'),
		...await import('../../app/ts/background/background.js'),
		...await import('../../app/ts/background/backgroundUtils.js'),
		...await import('../../app/ts/background/popupMessageHandlers.js'),
		...safeApps,
		initializeGnosisSafeAppsCompatibility: async (connections: WebsiteTabConnections) => {
			const feature = safeApps.createGnosisSafeAppsCompatibilityFeature(connections)
			Object.assign(connections, { lifecycle: feature.lifecycle })
			return await safeApps.initializeGnosisSafeAppsCompatibility(feature)
		},
		...await import('../../app/ts/background/websiteLifecycle.js'),
		...await import('../../app/ts/background/settings.js'),
		...await import('../../app/ts/background/settingsImport.js'),
		...await import('../../app/ts/utils/simulationModeGuard.js'),
		...await import('../../app/ts/background/addressBookStorage.js'),
		...await import('../../app/ts/background/connectionStatusStorage.js'),
		...await import('../../app/ts/background/dialogRequestStorage.js'),
		...await import('../../app/ts/background/errorDiagnosticsStorage.js'),
		...await import('../../app/ts/background/ethereumSubscriptionStorage.js'),
		...await import('../../app/ts/background/popupVisualisationStorage.js'),
		...await import('../../app/ts/background/requestStateStorage.js'),
		...await import('../../app/ts/background/tabStorage.js'),
		...await import('../../app/ts/background/websiteAccessPolicy.js'),
		...await import('../../app/ts/background/websiteTabConnections.js'),
		...await import('../../app/ts/background/windows/changeChain.js'),
		...await import('../../app/ts/background/windows/interceptorAccess.js'),
		...await import('../../app/ts/background/signerStateOwnership.js'),
	}
}

const isPortMessage = (message: unknown): message is PortMessage => typeof message === 'object'
	&& message !== null
	&& (!('error' in message) || message.error === undefined || (typeof message.error === 'object' && message.error !== null))

// The background only posts JSON objects to website ports; anything else is a bug the test should surface. The original object is kept so tests can compare whole messages.
function toPortMessage(message: unknown): PortMessage {
	if (!isPortMessage(message)) throw new Error(`Expected a port message object, got ${ JSON.stringify(message) }`)
	return message
}

// A tab like the one Chrome puts in a content-script port's sender.
const createSenderTab = (tabId: number): browser.tabs.Tab => ({ id: tabId, index: 0, windowId: 1, active: true, highlighted: false, pinned: false, incognito: false })

// A content-script port for tabId, named after the connection like the injected provider names it; frameId undefined means an MV2 sender without a frame id.
export function createPort(tabId: number, onPostMessage?: (message: PortMessage) => void, frameId?: number, connectionName = 0n) {
	const messages: PortMessage[] = []
	const { port } = createMockPort({
		name: `0x${ connectionName.toString(16) }`,
		sender: { tab: createSenderTab(tabId), ...(frameId === undefined ? {} : { frameId }) },
		onPostMessage: (message) => {
			const portMessage = toPortMessage(message)
			messages.push(portMessage)
			onPostMessage?.(portMessage)
		},
	})
	return { port, messages }
}

export function confirmedSignerOwnership(socket: { readonly connectionName: bigint }) {
	return {
		signerStateOwner: {
			connectionName: socket.connectionName,
			confirmed: true,
			generation: 1,
			providerGeneration: 1,
		},
	}
}

export async function waitForPortMessageCount(messages: readonly PortMessage[], method: string, count: number, timeoutMs = 1000) {
	await waitFor(() => messages.filter((message) => message.method === method).length >= count, { timeoutMs, intervalMs: 1, description: `${ count } ${ method } port message(s)` })
}

// A socket that no background or test listener waits on, so a window message for it only marks a position in the internal channel's message order.
const internalChannelMarkerSocket = { tabId: 2_147_483_647, connectionName: 0xffff_ffffn }

// Resolves once every window message the background has posted so far on its internal BroadcastChannel has reached the listeners, because a marker posted afterwards is delivered after them; use it before asserting that the background ignored or never sent such a message.
export async function waitForInternalWindowMessageDelivery() {
	const { INTERNAL_CHANNEL_NAME, sendInternalWindowMessage } = await import('../../app/ts/background/backgroundUtils.js')
	const { WindowMessage } = await import('../../app/ts/types/interceptor-messages.js')
	await flushMicrotasks()
	const receiver = new BroadcastChannel(INTERNAL_CHANNEL_NAME)
	const markerDelivered = Promise.withResolvers<void>()
	receiver.onmessage = (event) => {
		const parsed = WindowMessage.safeParse(event.data)
		if (parsed.success && parsed.value.data.socket.tabId === internalChannelMarkerSocket.tabId) markerDelivered.resolve()
	}
	try {
		sendInternalWindowMessage({ method: 'window_signer_accounts_changed', data: { socket: internalChannelMarkerSocket, signerStateOwnerGeneration: 0, signerProviderGeneration: 0 } })
		await settleWithin(markerDelivered.promise, 1000, 'The internal window message marker was not delivered')
	} finally {
		receiver.close()
	}
	await flushMicrotasks()
}

export function createEthereumWithGetBlockCounter(
	getBlockCalls: { count: number },
	{
		initialBlockPolling = true,
		getCodeResult,
		getStorageAtResult,
		getChainId,
		getBlockNumberResult,
		rpcNetwork,
	}: {
		readonly rpcNetwork?: RpcEntry
		readonly initialBlockPolling?: boolean
		readonly getCodeResult?: Uint8Array
		readonly getStorageAtResult?: bigint
		// Replaces EthereumClientService.getChainId, for example to count which services instance answered.
		readonly getChainId?: () => bigint
		readonly getBlockNumberResult?: bigint
	} = {},
) {
	const rpcEntry: RpcEntry = rpcNetwork ?? {
		name: 'Test RPC',
		chainId: 1n,
		httpsRpc: 'http://127.0.0.1:8545',
		currencyName: 'Ether',
		currencyTicker: 'ETH',
		primary: true,
		minimized: false,
	}
	let blockPolling = initialBlockPolling
	const ethereum = new Proxy(
		new EthereumClientService(
			new EthereumJSONRpcRequestHandler(rpcEntry.httpsRpc),
			async () => undefined,
			async () => undefined,
			rpcEntry,
		),
		{
			get(target, property, receiver) {
				if (property === 'isBlockPolling') return () => blockPolling
				if (property === 'setBlockPolling') return (enabled: boolean) => {
					// Like the real client, a retired one refuses to poll again.
					if (enabled && target.isRetired()) return false
					blockPolling = enabled
					return enabled
				}
				if (property === 'getBlock') {
					return async () => {
						getBlockCalls.count += 1
						return null
					}
				}
				if (property === 'getCode' && getCodeResult !== undefined) return async () => getCodeResult
				if (property === 'getStorageAt' && getStorageAtResult !== undefined) return async () => getStorageAtResult
				if (property === 'getChainId' && getChainId !== undefined) return getChainId
				if (property === 'getBlockNumber' && getBlockNumberResult !== undefined) return async () => getBlockNumberResult
				return Reflect.get(target, property, receiver)
			},
		},
	)
	const tokenPriceService = new TokenPriceService(ethereum, 60_000)
	return {
		ethereum,
		tokenPriceService,
		simulationServicesOwner: createTestSimulationServicesOwner({ ethereum, tokenPriceService }),
	}
}

export { addressString, createGnosisSafeTx, EthereumJsonRpcRequest, gnosisSafeTxToTypedDataJson }

export function getWalletSwitchRequestId(messages: readonly PortMessage[], index = -1) {
	const id = messages.filter(message => message.method === 'request_signer_to_wallet_switchEthereumChain').at(index)?.walletSwitchRequestId
	if (typeof id !== 'string') throw new Error('Missing wallet switch request ID')
	return id
}

export function createTestSimulationServicesOwner(initial: { ethereum: EthereumClientService, tokenPriceService: TokenPriceService }, reset?: (network: RpcEntry) => { ethereum: EthereumClientService, tokenPriceService: TokenPriceService }, observe: SimulationServicesUpdateObserver = async (services, outcome) => await (await import('../../app/ts/background/simulationServiceRefresh.js')).refreshAfterSimulationServicesUpdate(services, outcome)): SimulationServicesOwner {
	// The clients supply their own liveness when the test constructs them; this owner only swaps which pair it hands out.
	return createSimulationServicesOwnerForServices(initial.ethereum.getRpcEntry(), initial, (current, network) => reset === undefined ? current : reset(network), observe, async (error) => { await (await import('../../app/ts/utils/errors.js')).reportUnexpectedError(error, { code: 'simulation_services_refresh_failed' }) })
}
