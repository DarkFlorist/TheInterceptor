import { waitForBackgroundTasks } from './backgroundTasksTestHarness.js'
import { createTestSimulationServicesOwner } from './backgroundEthAccountsTestHarness.js'
import * as assert from 'assert'
import * as funtypes from 'funtypes'
import type { CompleteVisualizedSimulation } from '../../app/ts/types/visualizer-types.js'
import { CompleteVisualizedSimulation as CompleteVisualizedSimulationCodec, toPopupVisualisation, toResolvedSimulationState } from '../../app/ts/types/visualizer-types.js'
import { EthereumBlockHeader, EthereumQuantity, serialize } from '../../app/ts/types/wire-types.js'
import { EthereumClientService } from '../../app/ts/simulation/services/EthereumClientService.js'
import { TokenPriceService } from '../../app/ts/simulation/services/priceEstimator.js'
import type { RpcEntry, RpcNetwork } from '../../app/ts/types/rpc.js'
import { MessageToPopup } from '../../app/ts/types/interceptor-messages.js'
import { createGnosisSafeTx } from '../../app/ts/gnosisSafe/gnosisSafeCore.js'
import { getActiveStackContext } from '../../app/ts/utils/activeStackContext.js'
import { mockSignTransaction } from '../../app/ts/simulation/services/SimulationModeEthereumClientService.js'
import type { PreSimulationTransaction } from '../../app/ts/types/visualizer-types.js'
import { afterEach, describe, test } from 'bun:test'
import { alwaysLive } from '../../app/ts/simulation/services/clientLiveness.js'

type RuntimeMessage = {
	method?: string
	type?: string
	data?: unknown
}

type BrowserMock = {
	reset: () => void
	sentMessages: RuntimeMessage[]
	setPopupOpen: (isOpen: boolean) => void
}

type BrowserMockGlobals = {
	runtime: {
		lastError: { message?: string } | null | undefined
		sendMessage: (message: RuntimeMessage) => Promise<unknown>
		getManifest: () => { manifest_version: number }
		onMessage: { addListener: () => undefined; removeListener: () => undefined }
		onConnect: { addListener: () => undefined; removeListener: () => undefined }
	}
	storage: {
		local: {
			get: (keys?: string | string[] | Record<string, unknown> | null) => Promise<Record<string, unknown>>
			set: (items: Record<string, unknown>) => Promise<void>
			remove: (keys: string | string[]) => Promise<void>
		}
	}
	tabs: {
		query: () => Promise<unknown[]>
		get: () => Promise<undefined>
		update: () => Promise<undefined>
		onUpdated: { addListener: () => undefined; removeListener: () => undefined }
		onRemoved: { addListener: () => undefined; removeListener: () => undefined }
	}
	windows: {
		get: () => Promise<undefined>
		update: () => Promise<undefined>
	}
	action: {
		setIcon: () => Promise<undefined>
		setTitle: () => Promise<undefined>
		setBadgeText: () => Promise<undefined>
		setBadgeBackgroundColor: () => Promise<undefined>
	}
	browserAction: {
		setIcon: () => Promise<undefined>
		setTitle: () => Promise<undefined>
		setBadgeText: () => Promise<undefined>
		setBadgeBackgroundColor: () => Promise<undefined>
	}
	declarativeNetRequest: {
		getDynamicRules: () => Promise<readonly { id: number }[]>
		getSessionRules: () => Promise<readonly { id: number }[]>
		updateDynamicRules: (update: { removeRuleIds: readonly number[]; addRules?: readonly unknown[] }) => Promise<void>
		updateSessionRules: (update: { removeRuleIds: readonly number[]; addRules?: readonly unknown[] }) => Promise<void>
	}
}

const PopupSimulationChangedMessage = funtypes.ReadonlyObject({
	role: funtypes.Literal('all'),
	method: funtypes.Literal('popup_simulation_state_changed'),
	data: funtypes.ReadonlyObject({
		visualizedSimulatorState: CompleteVisualizedSimulationCodec,
	}),
}).asReadonly()

function createBrowserMock(): BrowserMock {
	const storageState: Record<string, unknown> = {}
	const sentMessages: RuntimeMessage[] = []
	let popupIsOpen = true
	const getItems = (keys?: string | string[] | Record<string, unknown> | null) => {
		if (keys === undefined || keys === null) return { ...storageState }
		if (Array.isArray(keys)) return Object.fromEntries(keys.map((key) => [key, storageState[key]]))
		if (typeof keys === 'string') return { [keys]: storageState[keys] }
		return Object.fromEntries(Object.entries(keys).map(([key, defaultValue]) => [key, key in storageState ? storageState[key] : defaultValue]))
	}

	const removeItems = (keys: string | string[]) => {
		const entries = Array.isArray(keys) ? keys : [keys]
		for (const key of entries) delete storageState[key]
	}

	const browserMock = {
		runtime: {
			lastError: null,
			async sendMessage(message: RuntimeMessage) {
				sentMessages.push(message)
				if (message.method === 'popup_isSimulationVisualizerOpen') {
					return { method: 'popup_isSimulationVisualizerOpen', data: { isOpen: popupIsOpen } }
				}
				if (message.method === 'popup_isMainPopupWindowOpen') {
					return { method: 'popup_isMainPopupWindowOpen', data: { isOpen: popupIsOpen } }
				}
				return undefined
			},
			getManifest: () => ({ manifest_version: 3 }),
			onMessage: { addListener: () => undefined, removeListener: () => undefined },
			onConnect: { addListener: () => undefined, removeListener: () => undefined },
		},
		storage: {
			local: {
				async get(keys?: string | string[] | Record<string, unknown> | null) { return getItems(keys) },
				async set(items: Record<string, unknown>) {
					Object.assign(storageState, items)
				},
				async remove(keys: string | string[]) { removeItems(keys) },
			},
		},
		tabs: {
			async query() { return [] },
			async get() { return undefined },
			async update() { return undefined },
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
		declarativeNetRequest: {
			async getDynamicRules() { return [] },
			async getSessionRules() { return [] },
			async updateDynamicRules() { return undefined },
			async updateSessionRules() { return undefined },
		},
	} satisfies BrowserMockGlobals

	const installBrowserGlobals = () => {
		Object.defineProperty(globalThis, 'browser', { value: browserMock, configurable: true, writable: true })
		Object.defineProperty(globalThis, 'chrome', { value: { runtime: { id: 'test-extension' } }, configurable: true, writable: true })
	}

	installBrowserGlobals()

	return {
		sentMessages,
		setPopupOpen(isOpen: boolean) {
			popupIsOpen = isOpen
		},
		reset() {
			for (const key of Object.keys(storageState)) delete storageState[key]
			sentMessages.length = 0
			installBrowserGlobals()
			browserMock.runtime.lastError = null
			popupIsOpen = true
		},
	}
}

const browserMock = createBrowserMock()

async function loadModules() {
	const popupVisualisationUpdater = await import('../../app/ts/background/popupVisualisationUpdater.js')
	const popupSimulationFingerprint = await import('../../app/ts/background/popupSimulationFingerprint.js')
	const popupMessageHandlers = await import('../../app/ts/background/popupMessageHandlers.js')
	const storageUtils = await import('../../app/ts/utils/storageUtils.js')
	const settings = await import('../../app/ts/background/settings.js')
	const background = await import('../../app/ts/background/background.js')
	const activeSettings = await import('../../app/ts/background/activeSettings.js')
	const walletSwitch = await import('../../app/ts/background/walletSwitch.js')
	const popupMessageRouting = await import('../../app/ts/background/popupMessageRouting.js')
	const requestStateStorage = await import('../../app/ts/background/requestStateStorage.js')
	const simulationUpdating = await import('../../app/ts/background/simulationUpdating.js')
	const simulationMode = await import('../../app/ts/simulation/services/SimulationModeEthereumClientService.js')
	const defaults = await import('../../app/ts/config/defaults.js')
	return {
		...popupVisualisationUpdater,
		...popupSimulationFingerprint,
		...popupMessageHandlers,
		...storageUtils,
		...settings,
		...background,
		...activeSettings,
		...walletSwitch,
		...popupMessageRouting,
		updateTransactionState: requestStateStorage.updateTransactionState,
		getGnosisSafeTransactionStacks: requestStateStorage.getGnosisSafeTransactionStacks,
		...simulationUpdating,
		...simulationMode,
		...defaults,
	}
}

const modulesPromise = loadModules()
type TestModules = Awaited<ReturnType<typeof loadModules>>

function buildStalePopupVisualisationState(
	rpcNetwork: TestModules['defaultRpcs'][number],
	defaultBlockManipulation: TestModules['DEFAULT_BLOCK_MANIPULATION'],
) {
	const simulationState = {
		success: true as const,
		simulationStateInput: [{
			stateOverrides: {},
			transactions: [],
			signedMessages: [],
			blockTimeManipulation: defaultBlockManipulation,
			simulateWithZeroBaseFee: false,
		}],
		simulatedBlocks: [{
			simulatedTransactions: [],
			signedMessages: [],
			stateOverrides: {},
			blockTimestamp: new Date('2024-01-01T00:00:12.000Z'),
			blockTimeManipulation: defaultBlockManipulation,
			blockBaseFeePerGas: 1n,
		}],
		blockNumber: 123n,
		blockTimestamp: new Date('2024-01-01T00:00:00.000Z'),
		baseFeePerGas: 1n,
		simulationConductedTimestamp: new Date('2024-01-01T00:00:00.000Z'),
		rpcNetwork,
	}

	return {
		addressBookEntries: [],
		tokenPriceEstimates: [],
		tokenPriceQuoteToken: undefined,
		namedTokenIds: [],
		simulationState: toResolvedSimulationState(simulationState),
		simulationUpdatingState: 'done' as const,
		simulationResultState: 'done' as const,
		simulationId: 7,
		visualizedSimulationState: {
			success: true as const,
			visualizedBlocks: [{
				simulatedAndVisualizedTransactions: [],
				visualizedPersonalSignRequests: [],
				blockTimeManipulation: defaultBlockManipulation,
			}],
		},
		numberOfAddressesMadeRich: 0,
	}
}

function createFakeEthereum(rpcNetwork: TestModules['defaultRpcs'][number]) {
	let blockPolling = false
	return {
		isCurrent: alwaysLive.isCurrent,
		getInstalledServices: alwaysLive.installedServices,
		isBlockPolling() {
			return blockPolling
		},
		setBlockPolling(enabled: boolean) {
			blockPolling = enabled
		},
		async getBlockNumber() {
			return 123n
		},
		getCachedBlock() {
			return {
				number: 123n,
				timestamp: new Date('2024-01-01T00:00:00.000Z'),
				baseFeePerGas: 1n,
				gasLimit: 30_000_000n,
			}
		},
		async getBlock() {
			return {
				number: 123n,
				timestamp: new Date('2024-01-01T00:00:00.000Z'),
				baseFeePerGas: 1n,
				gasLimit: 30_000_000n,
			}
		},
		getRpcEntry() {
			return rpcNetwork
		},
		getChainId() {
			return rpcNetwork.chainId
		},
	}
}

function getSimulationStateChangedMessages(messages: RuntimeMessage[]) {
	return messages.filter((message) => message.method === 'popup_simulation_state_changed')
}

function getExpectedPopupSimulationChangedMessage(popupVisualisation: Parameters<typeof toPopupVisualisation>[0]) {
	return serialize(PopupSimulationChangedMessage, {
		role: 'all',
		method: 'popup_simulation_state_changed',
		data: { visualizedSimulatorState: toPopupVisualisation(popupVisualisation) },
	} as const)
}

function assertDefinedEmptyPopupVisualisation(
	popupVisualisation: Pick<CompleteVisualizedSimulation, 'simulationUpdatingState' | 'simulationResultState' | 'simulationState' | 'visualizedSimulationState'>,
	_defaultBlockManipulation: TestModules['DEFAULT_BLOCK_MANIPULATION'],
) {
	assert.equal(popupVisualisation.simulationUpdatingState, 'done')
	assert.equal(popupVisualisation.simulationResultState, 'done')
	assert.equal(popupVisualisation.simulationState.kind, 'simulated')
	assert.equal(popupVisualisation.simulationState.value.success, true)
	assert.deepEqual(popupVisualisation.simulationState.value.simulationStateInput, [])
	assert.deepEqual(popupVisualisation.visualizedSimulationState, {
		success: true,
		visualizedBlocks: [],
	})
}

const {
	updatePopupVisualisationIfNeeded,
	browserStorageLocalGet,
	browserStorageLocalSet,
	changeActiveRpc,
	defaultActiveAddresses,
	defaultRpcs,
	resetSimulationStateFromConfig,
	updateTransactionState,
	getGnosisSafeTransactionStacks,
	DEFAULT_BLOCK_MANIPULATION,
} = await modulesPromise

const activeAddress = defaultActiveAddresses[0]?.address
const rpcNetwork = defaultRpcs[0]
if (activeAddress === undefined || rpcNetwork === undefined) throw new Error('test defaults are missing')
const sameChainRpcNetwork: RpcNetwork = {
	...rpcNetwork,
	name: 'Alternative Ethereum Mainnet',
	httpsRpc: 'https://mainnet.example.com',
	primary: false,
}
const otherChainRpcNetwork: RpcEntry = {
	...rpcNetwork,
	name: 'Test Chain',
	chainId: 2n,
	httpsRpc: 'https://chain.example.com',
	primary: false,
}

function createResetTestTransaction(transactionIdentifier: bigint, requiredChainId: bigint, safeAddress?: bigint): PreSimulationTransaction {
	const recipient = 0x2000000000000000000000000000000000000002n
	const transaction = {
		from: activeAddress,
		to: recipient,
		value: 0n,
		input: new Uint8Array(),
	}
	const safeTx = safeAddress === undefined ? undefined : createGnosisSafeTx(requiredChainId, safeAddress, transaction, transactionIdentifier)
	return {
		signedTransaction: mockSignTransaction({
			type: '1559',
			...transaction,
			nonce: transactionIdentifier,
			gas: 21_000n,
			chainId: requiredChainId,
			maxFeePerGas: 1n,
			maxPriorityFeePerGas: 1n,
		}),
		website: { websiteOrigin: 'https://example.com', icon: undefined, title: 'Example' },
		created: new Date('2024-01-01T00:00:00.000Z'),
		originalRequestParameters: { method: 'eth_sendTransaction', params: [transaction] },
		transactionIdentifier,
		simulationOptions: { requiredChainId },
		...(safeTx === undefined ? {} : {
			safeTransaction: {
				safeTx,
				safeTxHash: transactionIdentifier,
				created: new Date('2024-01-01T00:00:00.000Z'),
				websiteOrigin: 'https://example.com',
				transactionIdentifier,
				signatures: [],
			},
		}),
	}
}

const stalePopupVisualisation = buildStalePopupVisualisationState(rpcNetwork, DEFAULT_BLOCK_MANIPULATION)
const fakeEthereum = createFakeEthereum(rpcNetwork) as never as Parameters<typeof updatePopupVisualisationIfNeeded>[0]
const fakeTokenPriceService = {} as never as Parameters<typeof updatePopupVisualisationIfNeeded>[1]
// Selecting another endpoint installs services for it, which refresh the visualisation for that network.
const otherChainLatestBlock = serialize(EthereumBlockHeader, {
	author: 0n,
	difficulty: 0n,
	extraData: new Uint8Array(),
	gasLimit: 30_000_000n,
	gasUsed: 0n,
	hash: 0x1234n,
	logsBloom: 0n,
	miner: 0n,
	mixHash: 0n,
	nonce: 0n,
	number: 123n,
	parentHash: 0x1n,
	receiptsRoot: 0n,
	sha3Uncles: 0n,
	stateRoot: 0n,
	timestamp: new Date('2024-01-01T00:00:00.000Z'),
	size: 0n,
	totalDifficulty: 0n,
	uncles: [],
	baseFeePerGas: 1n,
	transactionsRoot: 0n,
	transactions: [],
	withdrawals: [],
	withdrawalsRoot: 0n,
})
const otherChainEthereum = new EthereumClientService({
	rpcUrl: otherChainRpcNetwork.httpsRpc,
	clearCache() { return undefined },
	async jsonRpcRequest(rpcRequest: { method: string }) {
		switch (rpcRequest.method) {
			case 'eth_blockNumber': return EthereumQuantity.serialize(123n)
			case 'eth_getBlockByNumber': return otherChainLatestBlock
			default: throw new Error(`Unexpected RPC method: ${ rpcRequest.method }`)
		}
	},
}, async () => undefined, async () => undefined, otherChainRpcNetwork)
const otherChainServices = { ethereum: otherChainEthereum, tokenPriceService: new TokenPriceService(otherChainEthereum, 60_000) }

afterEach(waitForBackgroundTasks)

describe('popup clear reset', () => {
	for (const captured of [false, true]) test(`signer-only snapshots publish passthrough without reading the previous provider (captured=${ captured })`, async () => {
		browserMock.reset()
		const signerOnly: RpcNetwork = { chainId: 99999n, httpsRpc: undefined, name: 'Signer only', currencyName: 'Ether?', currencyTicker: 'ETH?', primary: false, minimized: true }
		await browserStorageLocalSet({ activeRpcNetwork: signerOnly, independentActiveSimulationAddress: activeAddress, popupVisualisation: stalePopupVisualisation, interceptorTransactionStack: { operations: [] } })
		const { buildSimulationInput, captureSimulationSnapshot, getUpdatedSimulationState } = await import('../../app/ts/background/simulationUpdating.js')
		const snapshot = captured ? await captureSimulationSnapshot() : undefined
		const originalBlock = fakeEthereum.getBlock
		const originalNumber = fakeEthereum.getBlockNumber
		let providerReads = 0
		fakeEthereum.getBlock = async (...args) => { providerReads++; return await originalBlock(...args) }
		fakeEthereum.getBlockNumber = async (...args) => { providerReads++; return await originalNumber(...args) }
		try {
			const result = await updatePopupVisualisationIfNeeded(fakeEthereum, fakeTokenPriceService, { skipIfUnchanged: true, snapshot })
			if (snapshot !== undefined) assert.equal((await getUpdatedSimulationState(fakeEthereum, await buildSimulationInput(snapshot))).kind, 'passthrough')
			assert.equal(providerReads, 0)
			assert.equal(result.simulationState.kind, 'passthrough')
			assert.equal(result.simulationUpdatingState, 'done')
			assert.equal(result.simulationResultState, 'done')
		} finally {
			fakeEthereum.getBlock = originalBlock
			fakeEthereum.getBlockNumber = originalNumber
		}
	})

	for (const nextSimulationMode of [true, false]) test(`capture keeps the original rich address and stack mode during a settings change (nextSimulationMode=${ nextSimulationMode })`, async () => {
		browserMock.reset()
		await browserStorageLocalSet({ activeRpcNetwork: rpcNetwork, rpcEntries: [rpcNetwork], independentActiveSimulationAddress: activeAddress, simulationMode: true, makeCurrentAddressRich: true, interceptorTransactionStack: { operations: [] } })
		const { buildSimulationInput, captureSimulationSnapshot } = await import('../../app/ts/background/simulationUpdating.js')
		const originalGet = browser.storage.local.get
		let changed = false
		browser.storage.local.get = async keys => {
			const result = await originalGet(keys)
			if (!changed && Array.isArray(keys) && keys.includes('activeRpcNetwork')) {
				changed = true
				// Initial settings reads have captured their values; rich-address resolution has not started yet.
				await browserStorageLocalSet({ independentActiveSimulationAddress: activeAddress + 1n, simulationMode: nextSimulationMode })
			}
			return result
		}
		try {
			const snapshot = await captureSimulationSnapshot()
			assert.equal(changed, true)
			assert.deepEqual(getActiveStackContext(snapshot), { simulationMode: true })
			assert.equal(snapshot.richAddresses.length, 1)
			assert.deepEqual((await buildSimulationInput(snapshot)).simulationStateInput.flatMap(block => Object.keys(block.stateOverrides)), [`0x${ activeAddress.toString(16).padStart(40, '0') }`])
		} finally { browser.storage.local.get = originalGet }
	})

	test.each(['scheduled', 'direct consumer'] as const)('a later UI edit invalidates an in-flight %s RPC refresh', async entryPoint => {
		browserMock.reset()
		await browserStorageLocalSet({ activeRpcNetwork: rpcNetwork, independentActiveSimulationAddress: activeAddress, simulationMode: true, makeCurrentAddressRich: false, popupVisualisation: stalePopupVisualisation, interceptorTransactionStack: { operations: [] } })
		const { startPopupSimulationRefreshInBackground } = await import('../../app/ts/background/popupSimulationRefreshQueue.js')
		const { createDeferredSignal } = await import('./backgroundEthAccountsTestHarness.js')
		const modules = await modulesPromise
		const entered = createDeferredSignal()
		const release = createDeferredSignal()
		const originalGetBlock = fakeEthereum.getBlock
		let held = false
		fakeEthereum.getBlock = async (...args) => {
			if (!held) { held = true; entered.resolve(); await release.promise }
			return await originalGetBlock(...args)
		}
		const nextTime = { type: 'AddToTimestamp', deltaToAdd: 600n, deltaUnit: 'Seconds' } as const
		let directRefresh: Promise<unknown> | undefined
		try {
			if (entryPoint === 'scheduled') await startPopupSimulationRefreshInBackground({ ethereum: fakeEthereum, tokenPriceService: fakeTokenPriceService })
			else directRefresh = (await import('../../app/ts/background/popupVisualisationUpdater.js')).refreshPopupVisualisationForOpenConsumer(fakeEthereum, fakeTokenPriceService)
			await entered.promise
			await modules.setPreSimulationBlockTimeManipulation(nextTime)
			await startPopupSimulationRefreshInBackground({ ethereum: fakeEthereum, tokenPriceService: fakeTokenPriceService })
			release.resolve()
			await directRefresh
			await waitForBackgroundTasks()
			const publications = getSimulationStateChangedMessages(browserMock.sentMessages).flatMap(message => {
				const parsed = PopupSimulationChangedMessage.safeParse(message)
				return parsed.success ? [parsed.value.data.visualizedSimulatorState] : []
			})
			const completed = publications.filter(state => state.simulationUpdatingState === 'done')
			assert.equal(completed.length, 1)
			const final = completed[0]
			assert.ok(final?.simulationState.kind === 'simulated')
			assert.equal(final.simulationUpdatingState, 'done')
			assert.deepEqual(await modules.getPreSimulationBlockTimeManipulation(), nextTime)
		} finally {
			release.resolve()
			await directRefresh
			await waitForBackgroundTasks()
			fakeEthereum.getBlock = originalGetBlock
		}
	})

	test('a UI edit retires an explicit refresh paused before execution', async () => {
		browserMock.reset()
		await browserStorageLocalSet({ activeRpcNetwork: rpcNetwork, independentActiveSimulationAddress: activeAddress, simulationMode: true, makeCurrentAddressRich: false, popupVisualisation: stalePopupVisualisation, interceptorTransactionStack: { operations: [] } })
		const { runPopupSimulationRefresh, startPopupSimulationRefreshInBackground } = await import('../../app/ts/background/popupSimulationRefreshQueue.js')
		const { createDeferredSignal } = await import('./backgroundEthAccountsTestHarness.js')
		const entered = createDeferredSignal()
		const release = createDeferredSignal()
		const originalSend = browser.runtime.sendMessage
		let held = false
		browser.runtime.sendMessage = async message => {
			if (typeof message === 'object' && message !== null && 'method' in message && message.method === 'popup_isSimulationVisualizerOpen' && !held) {
				held = true
				entered.resolve()
				await release.promise
			}
			return await originalSend(message)
		}
		const explicit = runPopupSimulationRefresh({ ethereum: fakeEthereum, tokenPriceService: fakeTokenPriceService, invalidateOldState: true })
		try {
			await entered.promise
			await (await modulesPromise).setPreSimulationBlockTimeManipulation({ type: 'AddToTimestamp', deltaToAdd: 600n, deltaUnit: 'Seconds' })
			await startPopupSimulationRefreshInBackground({ ethereum: fakeEthereum, tokenPriceService: fakeTokenPriceService })
			release.resolve()
			await explicit
			await waitForBackgroundTasks()
			const completed = getSimulationStateChangedMessages(browserMock.sentMessages).filter(message => {
				const parsed = PopupSimulationChangedMessage.safeParse(message)
				return parsed.success && parsed.value.data.visualizedSimulatorState.simulationUpdatingState === 'done'
			})
			assert.equal(completed.length, 1, 'Only the current UI snapshot may complete')
		} finally {
			release.resolve()
			await explicit
			await waitForBackgroundTasks()
			browser.runtime.sendMessage = originalSend
		}
	})

	test('default UI invalidation completes even when the cached simulation input matches', async () => {
		browserMock.reset()
		await browserStorageLocalSet({ activeRpcNetwork: rpcNetwork, independentActiveSimulationAddress: activeAddress, simulationMode: true, makeCurrentAddressRich: false, interceptorTransactionStack: { operations: [] } })
		await updatePopupVisualisationIfNeeded(fakeEthereum, fakeTokenPriceService)
		const { startPopupSimulationRefreshInBackground } = await import('../../app/ts/background/popupSimulationRefreshQueue.js')
		await startPopupSimulationRefreshInBackground({ ethereum: fakeEthereum, tokenPriceService: fakeTokenPriceService })
		await waitForBackgroundTasks()
		const result = (await browserStorageLocalGet('popupVisualisation')).popupVisualisation
		assert.ok(result)
		assert.equal(result.simulationUpdatingState, 'done')
		assert.equal(result.simulationResultState, 'done')
	})

	test('complete visualization requests do not join a held interactive queue entry', async () => {
		browserMock.reset()
		await browserStorageLocalSet({ activeRpcNetwork: rpcNetwork, independentActiveSimulationAddress: activeAddress, popupVisualisation: stalePopupVisualisation, interceptorTransactionStack: { operations: [] } })
		const { runPopupSimulationRefresh } = await import('../../app/ts/background/popupSimulationRefreshQueue.js')
		const { requestCompleteVisualizedSimulation } = await import('../../app/ts/background/popupMessageHandlers.js')
		const { Future } = await import('../../app/ts/utils/future.js')
		const started = new Future<void>()
		const release = new Future<void>()
		const originalSend = browser.runtime.sendMessage
		let held = false
		browser.runtime.sendMessage = async message => {
			if (typeof message === 'object' && message !== null && 'method' in message && message.method === 'popup_isSimulationVisualizerOpen' && !held) {
				held = true
				started.resolve(undefined)
				await release
			}
			return await originalSend(message)
		}
		const queued = runPopupSimulationRefresh({ ethereum: fakeEthereum, tokenPriceService: fakeTokenPriceService, invalidateOldState: true })
		let timeout: ReturnType<typeof setTimeout> | undefined
		try {
			await started
			const result = await Promise.race([
				requestCompleteVisualizedSimulation(fakeEthereum, fakeTokenPriceService),
				new Promise<never>((_resolve, reject) => { timeout = setTimeout(() => reject(new Error('Complete visualization request joined the held queue')), 1000) }),
			])
			assert.equal(result.visualizedSimulatorState.simulationUpdatingState, 'done')
			assert.equal(result.visualizedSimulatorState.simulationResultState, 'done')
		} finally {
			clearTimeout(timeout)
			release.resolve(undefined)
			await queued
			browser.runtime.sendMessage = originalSend
		}
	})

	test('keeps the cached popup timestamp when refresh finds no simulation change', async () => {
		browserMock.reset()
		await browserStorageLocalSet({
			independentActiveSimulationAddress: activeAddress,
			interceptorTransactionStack: { operations: [] },
		})
		const modules = await modulesPromise
		const currentSimulationInput = await modules.getCurrentSimulationInput()
		const matchingPopupVisualisation = {
			...stalePopupVisualisation,
			simulationState: {
				kind: 'simulated' as const,
				value: {
					...stalePopupVisualisation.simulationState.value,
					simulationStateInput: currentSimulationInput,
				},
			},
		}
		await browserStorageLocalSet({ popupVisualisation: matchingPopupVisualisation })
		const storedPopupVisualisation = (await browserStorageLocalGet('popupVisualisation')).popupVisualisation
		assert.ok(storedPopupVisualisation)
		const storedSimulationState = storedPopupVisualisation.simulationState
		assert.equal(storedSimulationState.kind, 'simulated')
		assert.equal(
			modules.getPopupVisualisationFingerprint(currentSimulationInput, rpcNetwork, 123n),
			modules.getPopupVisualisationFingerprint(storedSimulationState.value.simulationStateInput, storedSimulationState.value.rpcNetwork, storedSimulationState.value.blockNumber),
		)
		const popupVisualisation = await updatePopupVisualisationIfNeeded(fakeEthereum, fakeTokenPriceService, { skipIfUnchanged: true })
		assert.equal(popupVisualisation.simulationId, matchingPopupVisualisation.simulationId)
		assert.equal(popupVisualisation.simulationState.kind, 'simulated')
		assert.equal(matchingPopupVisualisation.simulationState.kind, 'simulated')
		assert.equal(popupVisualisation.simulationState.value.simulationConductedTimestamp.getTime(), matchingPopupVisualisation.simulationState.value.simulationConductedTimestamp.getTime())
		assert.equal(getSimulationStateChangedMessages(browserMock.sentMessages).length, 0)
	})

	test('renders the captured refresh input and rich count after live settings change', async () => {
		browserMock.reset()
		await browserStorageLocalSet({ independentActiveSimulationAddress: activeAddress, makeCurrentAddressRich: false, interceptorTransactionStack: { operations: [] } })
		const modules = await modulesPromise
		const { buildSimulationInput, captureSimulationSnapshot } = await import('../../app/ts/background/simulationUpdating.js')
		const snapshot = await captureSimulationSnapshot()
		await browserStorageLocalSet({ makeCurrentAddressRich: true })
		const { simulationStateInput } = await buildSimulationInput(snapshot)
		assert.notDeepEqual(await modules.getCurrentSimulationInput(), simulationStateInput)
		const result = await updatePopupVisualisationIfNeeded(fakeEthereum, fakeTokenPriceService, { snapshot })
		assert.equal(result.numberOfAddressesMadeRich, 0)
		assert.equal(result.simulationState.kind, 'simulated')
		if (result.simulationState.kind !== 'simulated') throw new Error('Expected a simulated snapshot')
		assert.deepEqual(result.simulationState.value.simulationStateInput, simulationStateInput)
	})

	test('updates the cached popup active address without restamping the simulation', async () => {
		browserMock.reset()
		const nextActiveAddress = defaultActiveAddresses.find((entry) => entry.address !== activeAddress)?.address
		if (nextActiveAddress === undefined) throw new Error('test defaults are missing a second active address')
		await browserStorageLocalSet({
			independentActiveSimulationAddress: nextActiveAddress,
			simulationMode: true,
			currentTabId: -1,
			interceptorTransactionStack: { operations: [] },
		})
		await browser.storage.local.set({
			'tabState_-1': {
				tabId: -1,
				website: undefined,
				signerConnected: false,
				signerName: 'NoSignerDetected',
				signerAccounts: [],
				signerAccountError: undefined,
				signerChain: undefined,
				tabIconDetails: { icon: '../img/head.png', iconReason: 'The website has not requested to connect to The Interceptor.' },
				activeSigningAddress: undefined,
			},
		} as never)
		const modules = await modulesPromise
		const currentSimulationInput = await modules.getCurrentSimulationInput()
		const matchingPopupVisualisation = {
			...stalePopupVisualisation,
			simulationState: {
				...stalePopupVisualisation.simulationState,
				simulationStateInput: currentSimulationInput,
			},
		}
		await browserStorageLocalSet({ popupVisualisation: matchingPopupVisualisation })

		const { refreshHomeData } = modules
		await refreshHomeData(fakeEthereum, fakeTokenPriceService, new Map(), true, 1, async () => undefined, false)

		const popupVisualisation = (await browserStorageLocalGet('popupVisualisation')).popupVisualisation
		assert.ok(popupVisualisation)
		assert.equal('activeAddress' in popupVisualisation, false)
		assert.equal(popupVisualisation.simulationState.kind, 'simulated')
		assert.equal(matchingPopupVisualisation.simulationState.kind, 'simulated')
		assert.equal(popupVisualisation.simulationState.value.simulationConductedTimestamp.getTime(), matchingPopupVisualisation.simulationState.value.simulationConductedTimestamp.getTime())

		const homePageMessage = browserMock.sentMessages.find((message) => message.method === 'popup_UpdateHomePage')
		assert.ok(homePageMessage)
		assert.equal((homePageMessage as { data: { settings: { activeSimulationAddress: bigint | undefined } } }).data.settings.activeSimulationAddress, nextActiveAddress)
	})

	test('publish an empty popup visualisation even when previous state was done', async () => {
		browserMock.reset()
		await browserStorageLocalSet({
			independentActiveSimulationAddress: activeAddress,
			popupVisualisation: stalePopupVisualisation,
			interceptorTransactionStack: { operations: [] },
		})

		await updatePopupVisualisationIfNeeded(fakeEthereum, fakeTokenPriceService)

		const popupVisualisation = (await browserStorageLocalGet('popupVisualisation')).popupVisualisation
		assert.ok(popupVisualisation)
		assert.equal(popupVisualisation.simulationId, stalePopupVisualisation.simulationId + 1)
		assertDefinedEmptyPopupVisualisation(popupVisualisation, DEFAULT_BLOCK_MANIPULATION)

		const changedMessages = getSimulationStateChangedMessages(browserMock.sentMessages)
		assert.equal(changedMessages.length > 0, true)
		assert.deepEqual(changedMessages.at(-1), getExpectedPopupSimulationChangedMessage(popupVisualisation))
	})

	test('clears simulation-mode operations while preserving Gnosis Safe stacks', async () => {
		browserMock.reset()
		await updateTransactionState(() => ({
			interceptorTransactionStack: { operations: [{ type: 'TimeManipulation', blockTimeManipulation: DEFAULT_BLOCK_MANIPULATION }] },
			safeTransactionStacks: [{
				chainId: 1n,
				safeAddress: 0x1234n,
				safeVersion: '1.4.1',
				baseNonce: 0n,
				threshold: 1n,
				transactions: [],
			}],
		}))
		await browserStorageLocalSet({
			independentActiveSimulationAddress: activeAddress,
			popupVisualisation: stalePopupVisualisation,
		})

		await resetSimulationStateFromConfig(createTestSimulationServicesOwner({ ethereum: fakeEthereum, tokenPriceService: fakeTokenPriceService }))
		await waitForBackgroundTasks()

		const interceptorTransactionStack = (await browserStorageLocalGet('interceptorTransactionStack')).interceptorTransactionStack
		const popupVisualisation = (await browserStorageLocalGet('popupVisualisation')).popupVisualisation
		assert.deepEqual(interceptorTransactionStack, { operations: [] })
		assert.equal((await getGnosisSafeTransactionStacks()).length, 1)
		assert.ok(popupVisualisation)
		assertDefinedEmptyPopupVisualisation(popupVisualisation, DEFAULT_BLOCK_MANIPULATION)

		const changedMessages = getSimulationStateChangedMessages(browserMock.sentMessages)
		assert.equal(changedMessages.some(message => {
			const parsed = PopupSimulationChangedMessage.safeParse(message)
			return parsed.success && parsed.value.data.visualizedSimulatorState.simulationResultState === 'invalid'
		}), true, 'Reset must invalidate the old visualization before publishing the cleared stack')
		assert.deepEqual(changedMessages.at(-1), getExpectedPopupSimulationChangedMessage(popupVisualisation))
	})

	test('clears only the active Gnosis Safe stack in signing mode', async () => {
		browserMock.reset()
		const activeSafeAddress = 0x3000000000000000000000000000000000000003n
		const otherSafeAddress = 0x4000000000000000000000000000000000000004n
		const activeChainId = rpcNetwork.chainId
		const anotherChainId = activeChainId + 1n
		const ordinaryTransaction = createResetTestTransaction(1n, activeChainId)
		const activeSafeTransaction = createResetTestTransaction(2n, activeChainId, activeSafeAddress)
		const otherSafeTransaction = createResetTestTransaction(3n, activeChainId, otherSafeAddress)
		const otherChainTransaction = createResetTestTransaction(4n, anotherChainId, activeSafeAddress)
		await updateTransactionState(() => ({
			interceptorTransactionStack: { operations: [
				{ type: 'Transaction', preSimulationTransaction: ordinaryTransaction },
				{ type: 'Transaction', preSimulationTransaction: activeSafeTransaction },
				{ type: 'Transaction', preSimulationTransaction: otherSafeTransaction },
				{ type: 'Transaction', preSimulationTransaction: otherChainTransaction },
			] },
			safeTransactionStacks: [
				{ chainId: activeChainId, safeAddress: activeSafeAddress, safeVersion: '1.4.1', baseNonce: 0n, threshold: 1n, transactions: [] },
				{ chainId: activeChainId, safeAddress: otherSafeAddress, safeVersion: '1.4.1', baseNonce: 0n, threshold: 1n, transactions: [] },
				{ chainId: anotherChainId, safeAddress: activeSafeAddress, safeVersion: '1.4.1', baseNonce: 0n, threshold: 1n, transactions: [] },
			],
		}))
		await browserStorageLocalSet({
			simulationMode: false,
			activeSigningSafeAddress: activeSafeAddress,
			activeRpcNetwork: rpcNetwork,
			popupVisualisation: stalePopupVisualisation,
		})

		await resetSimulationStateFromConfig(createTestSimulationServicesOwner({ ethereum: fakeEthereum, tokenPriceService: fakeTokenPriceService }))
		await waitForBackgroundTasks()

		const storedStack = (await browserStorageLocalGet('interceptorTransactionStack')).interceptorTransactionStack
		assert.deepEqual(storedStack.operations.map((operation) => operation.preSimulationTransaction.transactionIdentifier), [1n, 3n, 4n])
		assert.deepEqual((await getGnosisSafeTransactionStacks()).map((stack) => [stack.chainId, stack.safeAddress]), [
			[activeChainId, otherSafeAddress],
			[anotherChainId, activeSafeAddress],
		])
	})

	test('preserves the interceptor stack when changing rpc within the same chain', async () => {
		browserMock.reset()
		browserMock.setPopupOpen(false)
		const resets: RpcNetwork[] = []
		const simulationServicesOwner = createTestSimulationServicesOwner({ ethereum: fakeEthereum, tokenPriceService: fakeTokenPriceService }, (nextRpcEntry: RpcNetwork) => {
			resets.push(nextRpcEntry)
			return { ethereum: fakeEthereum, tokenPriceService: fakeTokenPriceService }
		})
		const interceptorTransactionStack = { operations: [{ type: 'TimeManipulation', blockTimeManipulation: DEFAULT_BLOCK_MANIPULATION }] as const }
		await browserStorageLocalSet({
			independentActiveSimulationAddress: activeAddress,
			activeRpcNetwork: rpcNetwork,
			simulationMode: true,
			popupVisualisation: stalePopupVisualisation,
			interceptorTransactionStack,
		})

		await changeActiveRpc(simulationServicesOwner, new Map(), sameChainRpcNetwork, { source: 'dapp', simulationMode: true, signerTabId: undefined })

		const modules = await modulesPromise
		const updatedSettings = await modules.requireSettingsWithReadableNetwork()
		const storedInterceptorTransactionStack = (await browserStorageLocalGet('interceptorTransactionStack')).interceptorTransactionStack
		const popupVisualisation = (await browserStorageLocalGet('popupVisualisation')).popupVisualisation
		assert.deepEqual(updatedSettings.activeRpcNetwork, sameChainRpcNetwork)
		assert.deepEqual(storedInterceptorTransactionStack, interceptorTransactionStack)
		assert.equal(popupVisualisation.simulationUpdatingState, 'updating')
		assert.equal(popupVisualisation.simulationResultState, 'invalid')
		assert.deepEqual(resets, [sameChainRpcNetwork])
		assert.equal(getSimulationStateChangedMessages(browserMock.sentMessages).length, 1)
	})

	test('broadcasts the RPC list when changing rpc promotes a new primary', async () => {
		browserMock.reset()
		const simulationServicesOwner = createTestSimulationServicesOwner({ ethereum: fakeEthereum, tokenPriceService: fakeTokenPriceService }, () => ({ ethereum: fakeEthereum, tokenPriceService: fakeTokenPriceService }))
		await browserStorageLocalSet({
			independentActiveSimulationAddress: activeAddress,
			activeRpcNetwork: rpcNetwork,
			simulationMode: true,
			rpcEntries: [{ ...rpcNetwork, primary: true }, sameChainRpcNetwork],
		})

		await changeActiveRpc(simulationServicesOwner, new Map(), sameChainRpcNetwork, { source: 'dapp', simulationMode: true, signerTabId: undefined })

		const rpcListUpdates = browserMock.sentMessages.filter((message) => message.method === 'popup_update_rpc_list')
		assert.deepEqual(rpcListUpdates, [serialize(MessageToPopup, { role: 'all', method: 'popup_update_rpc_list', data: [{ ...rpcNetwork, primary: false }, { ...sameChainRpcNetwork, primary: true }] })])
	})

	test('clears the interceptor stack when changing rpc to another chain', async () => {
		browserMock.reset()
		const resets: RpcNetwork[] = []
		const simulationServicesOwner = createTestSimulationServicesOwner({ ethereum: fakeEthereum, tokenPriceService: fakeTokenPriceService }, (nextRpcEntry: RpcNetwork) => {
			resets.push(nextRpcEntry)
			return otherChainServices
		})
		await browserStorageLocalSet({
			independentActiveSimulationAddress: activeAddress,
			activeRpcNetwork: rpcNetwork,
			simulationMode: true,
			popupVisualisation: stalePopupVisualisation,
			interceptorTransactionStack: { operations: [{ type: 'TimeManipulation', blockTimeManipulation: DEFAULT_BLOCK_MANIPULATION }] },
		})

		await changeActiveRpc(simulationServicesOwner, new Map(), otherChainRpcNetwork, { source: 'dapp', simulationMode: true, signerTabId: undefined })
		await waitForBackgroundTasks()

		const modules = await modulesPromise
		const updatedSettings = await modules.requireSettingsWithReadableNetwork()
		const interceptorTransactionStack = (await browserStorageLocalGet('interceptorTransactionStack')).interceptorTransactionStack
		const popupVisualisation = (await browserStorageLocalGet('popupVisualisation')).popupVisualisation
		assert.deepEqual(updatedSettings.activeRpcNetwork, otherChainRpcNetwork)
		assert.deepEqual(interceptorTransactionStack, { operations: [] })
		assert.ok(popupVisualisation)
		assertDefinedEmptyPopupVisualisation(popupVisualisation, DEFAULT_BLOCK_MANIPULATION)
		assert.deepEqual(resets, [otherChainRpcNetwork])

		const changedMessages = getSimulationStateChangedMessages(browserMock.sentMessages)
		assert.equal(changedMessages.length > 0, true)
		assert.deepEqual(changedMessages.at(-1), getExpectedPopupSimulationChangedMessage(popupVisualisation))
	})

	test('return the complete visualized simulation reply through the background popup handler', async () => {
		browserMock.reset()
		await browserStorageLocalSet({
			independentActiveSimulationAddress: activeAddress,
			popupVisualisation: stalePopupVisualisation,
			interceptorTransactionStack: { operations: [] },
		})

		const modules = await modulesPromise
		const reply = await modules.popupMessageHandler(
			new Map(),
			createTestSimulationServicesOwner({ ethereum: fakeEthereum, tokenPriceService: fakeTokenPriceService }),
			{ method: 'popup_requestCompleteVisualizedSimulation' },
			async () => undefined,
		)

		assert.ok(reply !== undefined && reply !== null && typeof reply === 'object' && 'method' in reply && reply.method === 'popup_requestCompleteVisualizedSimulation')
		assert.ok('visualizedSimulatorState' in reply)
		const visualizedSimulatorState = reply.visualizedSimulatorState
		assert.ok(visualizedSimulatorState !== undefined && visualizedSimulatorState !== null && typeof visualizedSimulatorState === 'object')
		assert.ok('simulationId' in visualizedSimulatorState && 'simulationResultState' in visualizedSimulatorState && 'simulationState' in visualizedSimulatorState)
		assert.equal(visualizedSimulatorState.simulationId, stalePopupVisualisation.simulationId + 1)
		assert.equal(visualizedSimulatorState.simulationResultState, stalePopupVisualisation.simulationResultState)
		const simulationState = visualizedSimulatorState.simulationState
		assert.ok(simulationState !== undefined && simulationState !== null && typeof simulationState === 'object' && 'kind' in simulationState)
		assert.equal(simulationState.kind, 'simulated')
		assert.equal(simulationState.value.blockNumber, '0x7b')
	})
})
