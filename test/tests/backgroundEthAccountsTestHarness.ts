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
export type PortMessage = { bridgeRequestSettled?: unknown, walletSwitchRequestId?: unknown, type?: unknown, method?: unknown, result?: unknown, requestId?: unknown, error?: { code?: unknown, message?: unknown } }
export const noopPublishRpcConnectionStatus: PublishRpcConnectionStatus = async () => undefined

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
		...await import('../../app/ts/background/storageVariables.js'),
		...await import('../../app/ts/background/websiteAccessPolicy.js'),
		...await import('../../app/ts/background/websiteTabConnections.js'),
		...await import('../../app/ts/background/windows/changeChain.js'),
		...await import('../../app/ts/background/windows/interceptorAccess.js'),
		...await import('../../app/ts/background/signerStateOwnership.js'),
	}
}

export function createPort(tabId: number, onPostMessage?: (message: PortMessage) => void, frameId?: number, connectionName = 0n) {
	const messages: PortMessage[] = []
	const port = {
		name: `0x${ connectionName.toString(16) }`,
		sender: { tab: { id: tabId }, ...(frameId === undefined ? {} : { frameId }) },
		postMessage(message: unknown) {
			const typedMessage = message as PortMessage
			messages.push(typedMessage)
			onPostMessage?.(typedMessage)
		},
	} as unknown as browser.runtime.Port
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

export async function waitForPortMessageCount(messages: readonly PortMessage[], method: string, count: number, timeoutMs = 100) {
	const deadline = Date.now() + timeoutMs
	while (messages.filter((message) => message.method === method).length < count) {
		if (Date.now() >= deadline) throw new Error(`Missing ${ method } port message`)
		await new Promise((resolve) => setTimeout(resolve, 0))
	}
}

export function createEthereumWithGetBlockCounter(
	getBlockCalls: { count: number },
	{
		initialBlockPolling = true,
		getCodeResult,
		getStorageAtResult,
		getBlockNumberResult,
		rpcNetwork,
	}: {
		readonly rpcNetwork?: RpcEntry
		readonly initialBlockPolling?: boolean
		readonly getCodeResult?: Uint8Array
		readonly getStorageAtResult?: bigint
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
