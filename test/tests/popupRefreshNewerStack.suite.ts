import { isRecord } from '../../app/ts/utils/runtimeTypeGuards.js'
import * as assert from 'assert'
import { test } from 'bun:test'
import { createAcceptConfirmation, pendingTransaction, withSimulatedTransactionResult, browserMock, fakeRequestHandler, fakeRpcNetwork, modules, uniqueRequestIdentifier } from './confirmTransactionTestHarness.js'
import { updatePopupVisualisationIfNeeded, updatePopupVisualisationState } from '../../app/ts/background/popupVisualisationUpdater.js'
import { getPopupVisualisationForDisplay, setStoredPopupVisualisationState } from '../../app/ts/background/popupVisualisationStorage.js'
import { CompleteVisualizedSimulation, createPassthroughCompleteVisualizedSimulation, toResolvedSimulationState } from '../../app/ts/types/visualizer-types.js'
import { Future } from '../../app/ts/utils/future.js'
import { buildSimulationInput, captureSimulationSnapshot } from '../../app/ts/background/simulationUpdating.js'
import type { RpcNetwork } from '../../app/ts/types/rpc.js'
import { createSimulationServicesOwnerForServices, type SimulationServices, type SimulationServicesOwner } from '../../app/ts/simulation/serviceLifecycle.js'
import { runPopupSimulationRefresh, startPopupSimulationRefreshInBackground } from '../../app/ts/background/popupSimulationRefreshQueue.js'
import { waitForBackgroundTasks } from './backgroundTasksTestHarness.js'

// These races append an accepted transaction, so provide a successful reviewed result rather than the shared fixture's empty visualisation.
async function createAcceptForRefreshRace() {
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [withSimulatedTransactionResult(pendingTransaction)] })
	return await createAcceptConfirmation(uniqueRequestIdentifier)
}

// Both entry points: a direct refresh captures its snapshot itself, the interactive queue supplies one captured before it runs.
const olderRefreshEntryPoints = [
	{ name: 'an older popup refresh', start: async (services: SimulationServices) => await updatePopupVisualisationIfNeeded(services.ethereum, services.tokenPriceService, { skipIfUnchanged: true }) },
	{ name: 'an older queued popup refresh', start: async (services: SimulationServices) => await runPopupSimulationRefresh(services) },
]

for (const entryPoint of olderRefreshEntryPoints) test(`${ entryPoint.name } held in its unchanged-input check does not replace the refresh for a newer stack`, async () => {
	await modules.browserStorageLocalSet({ simulationMode: true, activeRpcNetwork: fakeRpcNetwork })
	// A finished visualisation for another block, so the older refresh's unchanged-input check reads the block number and then decides to refresh.
	await setStoredPopupVisualisationState({
		...createPassthroughCompleteVisualizedSimulation(7, 'done'),
		simulationState: toResolvedSimulationState({
			success: true,
			simulationStateInput: [],
			simulatedBlocks: [],
			blockNumber: 100n,
			blockTimestamp: new Date('2024-01-01T00:00:00.000Z'),
			baseFeePerGas: 1n,
			simulationConductedTimestamp: new Date('2024-01-01T00:00:00.000Z'),
			rpcNetwork: fakeRpcNetwork,
		}),
		visualizedSimulationState: { success: true, visualizedBlocks: [] },
	})

	const olderRefreshReadsBlockNumber = new Future<void>()
	const releaseOlderRefresh = new Future<void>()
	let blockNumberReads = 0
	const ethereum = new modules.EthereumClientService({
		...fakeRequestHandler,
		async jsonRpcRequest(rpcRequest: { method: string, params?: readonly unknown[] }) {
			if (rpcRequest.method === 'eth_blockNumber' && blockNumberReads++ === 0) {
				olderRefreshReadsBlockNumber.resolve(undefined)
				await releaseOlderRefresh
			}
			return await fakeRequestHandler.jsonRpcRequest(rpcRequest)
		},
	}, async () => undefined, async () => undefined, fakeRpcNetwork)
	const tokenPriceService = new modules.TokenPriceService(ethereum, 60_000)

	const originalSendMessage = browser.runtime.sendMessage
	browser.runtime.sendMessage = async message => {
		if (typeof message === 'object' && message !== null && 'method' in message && message.method === 'popup_isSimulationVisualizerOpen') {
			return { method: 'popup_isSimulationVisualizerOpen', data: { isOpen: true } }
		}
		return await originalSendMessage(message)
	}
	try {
		// The older refresh captures the empty stack, then waits inside its unchanged-input check.
		const olderRefresh = entryPoint.start({ ethereum, tokenPriceService })
		await olderRefreshReadsBlockNumber

		// Accepting the simulation-mode request appends it to the stack and refreshes the visualisation for the newer stack.
		await modules.resolvePendingTransactionOrMessage(ethereum, tokenPriceService, new Map(), await createAcceptForRefreshRace())
		assert.equal((await modules.getInterceptorTransactionStack()).operations.length, 1)

		releaseOlderRefresh.resolve(undefined)
		await olderRefresh
	} finally {
		releaseOlderRefresh.resolve(undefined)
		browser.runtime.sendMessage = originalSendMessage
	}

	const stored = await getPopupVisualisationForDisplay()
	assert.equal(stored.simulationUpdatingState, 'done')
	assert.equal(stored.simulationResultState, 'done')
	if (stored.simulationState.kind !== 'simulated') throw new Error('Expected a simulated visualisation')
	assert.deepEqual(stored.simulationState.value.simulationStateInput.map((block) => block.transactions.length), [1])

	const lastPublication = browserMock.sentMessages.filter((message) => message.method === 'popup_simulation_state_changed').at(-1)
	assert.deepEqual(lastPublication?.data, { visualizedSimulatorState: modules.serialize(CompleteVisualizedSimulation, stored) })
})

test('a refresh skipped as unchanged does not stop an earlier refresh from finishing an updating visualisation', async () => {
	await modules.browserStorageLocalSet({ simulationMode: true, activeRpcNetwork: fakeRpcNetwork })
	const ethereum = new modules.EthereumClientService(fakeRequestHandler, async () => undefined, async () => undefined, fakeRpcNetwork)
	const tokenPriceService = new modules.TokenPriceService(ethereum, 60_000)
	// An updating visualisation for the current input, as a refresh whose RPC fetch failed leaves it: a skipIfUnchanged refresh finds it unchanged.
	const currentSnapshot = await captureSimulationSnapshot()
	await setStoredPopupVisualisationState({
		...createPassthroughCompleteVisualizedSimulation(7, 'done', currentSnapshot.richAddresses.length),
		simulationUpdatingState: 'updating',
		simulationState: toResolvedSimulationState({
			success: true,
			simulationStateInput: (await buildSimulationInput(currentSnapshot)).simulationStateInput,
			simulatedBlocks: [],
			blockNumber: await ethereum.getBlockNumber(undefined),
			blockTimestamp: new Date('2024-01-01T00:00:00.000Z'),
			baseFeePerGas: 1n,
			simulationConductedTimestamp: new Date('2024-01-01T00:00:00.000Z'),
			rpcNetwork: fakeRpcNetwork,
		}),
		visualizedSimulationState: { success: true, visualizedBlocks: [] },
	})

	const earlierRefreshReadsSettings = new Future<void>()
	const releaseEarlierRefresh = new Future<void>()
	let holdNextSettingsRead = true
	browserMock.setStorageGetHandler(async (keys, readStoredItems) => {
		if (holdNextSettingsRead && Array.isArray(keys) && keys.includes('activeRpcNetwork')) {
			holdNextSettingsRead = false
			earlierRefreshReadsSettings.resolve(undefined)
			await releaseEarlierRefresh
		}
		return readStoredItems()
	})
	const originalSendMessage = browser.runtime.sendMessage
	browser.runtime.sendMessage = async message => {
		if (typeof message === 'object' && message !== null && 'method' in message && message.method === 'popup_isSimulationVisualizerOpen') {
			return { method: 'popup_isSimulationVisualizerOpen', data: { isOpen: true } }
		}
		return await originalSendMessage(message)
	}
	try {
		// The earlier refresh has passed its open-consumer check and waits while capturing the stack.
		const earlierRefresh = updatePopupVisualisationIfNeeded(ethereum, tokenPriceService)
		await earlierRefreshReadsSettings

		const skipped = await updatePopupVisualisationIfNeeded(ethereum, tokenPriceService, { skipIfUnchanged: true })
		assert.equal(skipped.simulationId, 7)
		assert.equal(skipped.simulationUpdatingState, 'updating')

		releaseEarlierRefresh.resolve(undefined)
		await earlierRefresh
	} finally {
		releaseEarlierRefresh.resolve(undefined)
		browser.runtime.sendMessage = originalSendMessage
	}

	const stored = await getPopupVisualisationForDisplay()
	assert.equal(stored.simulationId, 8)
	assert.equal(stored.simulationUpdatingState, 'done')
	assert.equal(stored.simulationResultState, 'done')
	const lastPublication = browserMock.sentMessages.filter((message) => message.method === 'popup_simulation_state_changed').at(-1)
	assert.deepEqual(lastPublication?.data, { visualizedSimulatorState: modules.serialize(CompleteVisualizedSimulation, stored) })
})

// Same chain on another endpoint: selecting it installs new services but keeps the simulation stack.
const otherEndpointNetwork = { ...fakeRpcNetwork, name: 'Test Chain (other endpoint)', httpsRpc: 'https://other-endpoint.example.invalid' }

function createNetworkSwitchFixture({ refreshReplacements = true } = {}) {
	const firstEndpointReadsBlockNumber = new Future<void>()
	const releaseFirstEndpointBlockNumber = new Future<void>()
	let holdFirstEndpointBlockNumber = false
	let firstEndpointSimulations = 0
	const firstEndpointEthereum = new modules.EthereumClientService({
		...fakeRequestHandler,
		async jsonRpcRequest(rpcRequest: { method: string, params?: readonly unknown[] }) {
			if (rpcRequest.method === 'eth_simulateV1') firstEndpointSimulations++
			if (rpcRequest.method === 'eth_blockNumber' && holdFirstEndpointBlockNumber) {
				holdFirstEndpointBlockNumber = false
				firstEndpointReadsBlockNumber.resolve(undefined)
				await releaseFirstEndpointBlockNumber
			}
			return await fakeRequestHandler.jsonRpcRequest(rpcRequest)
		},
	}, async () => undefined, async () => undefined, fakeRpcNetwork, { isCurrent: () => currentServices === firstEndpointServices, installedServices: () => currentServices })
	const firstEndpointServices: SimulationServices = { ethereum: firstEndpointEthereum, tokenPriceService: new modules.TokenPriceService(firstEndpointEthereum, 60_000) }
	const otherEndpointSimulates = new Future<void>()
	const releaseOtherEndpointSimulation = new Future<void>()
	let holdOtherEndpointSimulation = false
	let otherEndpointCancelledRequests = 0
	const otherEndpointEthereum = new modules.EthereumClientService({
		...fakeRequestHandler,
		rpcUrl: otherEndpointNetwork.httpsRpc,
		async jsonRpcRequest(rpcRequest: { method: string, params?: readonly unknown[] }, requestAbortController?: AbortController) {
			// Like the real request handler, a cancelled refresh's requests fail, so cancelling this endpoint's refresh is observable.
			if (requestAbortController?.signal.aborted) {
				otherEndpointCancelledRequests++
				throw new Error(requestAbortController.signal.reason)
			}
			if (rpcRequest.method === 'eth_simulateV1' && holdOtherEndpointSimulation) {
				holdOtherEndpointSimulation = false
				otherEndpointSimulates.resolve(undefined)
				await releaseOtherEndpointSimulation
			}
			return await fakeRequestHandler.jsonRpcRequest(rpcRequest)
		},
	}, async () => undefined, async () => undefined, otherEndpointNetwork, { isCurrent: () => currentServices === otherEndpointServices, installedServices: () => currentServices })
	const otherEndpointServices: SimulationServices = { ethereum: otherEndpointEthereum, tokenPriceService: new modules.TokenPriceService(otherEndpointEthereum, 60_000) }
	let currentServices = firstEndpointServices
	const otherEndpointInstalled = new Future<void>()
	const simulationServicesOwner: SimulationServicesOwner = createSimulationServicesOwnerForServices(fakeRpcNetwork, firstEndpointServices, () => {
		currentServices = otherEndpointServices
		otherEndpointInstalled.resolve(undefined)
		return currentServices
	}, async (services, outcome) => {
		if (refreshReplacements) await (await import('../../app/ts/background/simulationServiceRefresh.js')).refreshAfterSimulationServicesUpdate(services, outcome)
	}, async (error) => { await (await import('../../app/ts/utils/errors.js')).reportUnexpectedError(error, { code: 'simulation_services_refresh_failed' }) })

	return {
		firstEndpointServices,
		simulationServicesOwner,
		otherEndpointInstalled,
		firstEndpointReadsBlockNumber,
		releaseFirstEndpointBlockNumber,
		holdNextFirstEndpointBlockNumber: () => { holdFirstEndpointBlockNumber = true },
		otherEndpointSimulates,
		releaseOtherEndpointSimulation,
		holdNextOtherEndpointSimulation: () => { holdOtherEndpointSimulation = true },
		releaseAll: () => {
			releaseFirstEndpointBlockNumber.resolve(undefined)
			releaseOtherEndpointSimulation.resolve(undefined)
		},
		getFirstEndpointSimulations: () => firstEndpointSimulations,
		getOtherEndpointCancelledRequests: () => otherEndpointCancelledRequests,
	}
}

function openVisualisationConsumer() {
	const originalSendMessage = browser.runtime.sendMessage
	browser.runtime.sendMessage = async message => {
		if (typeof message === 'object' && message !== null && 'method' in message && message.method === 'popup_isSimulationVisualizerOpen') {
			return { method: 'popup_isSimulationVisualizerOpen', data: { isOpen: true } }
		}
		return await originalSendMessage(message)
	}
	return () => { browser.runtime.sendMessage = originalSendMessage }
}

async function acceptTransactionOnFirstEndpoint(fixture: ReturnType<typeof createNetworkSwitchFixture>) {
	await modules.browserStorageLocalSet({ simulationMode: true, activeRpcNetwork: fakeRpcNetwork })
	await modules.resolvePendingTransactionOrMessage(fixture.firstEndpointServices.ethereum, fixture.firstEndpointServices.tokenPriceService, new Map(), await createAcceptForRefreshRace())
	assert.equal((await modules.getInterceptorTransactionStack()).operations.length, 1)
}

// Accepts the pending transaction while no consumer is open, so the stack holds it without a refresh, then selects the other endpoint and lets its refresh publish.
async function switchToOtherEndpointWithTransaction(fixture: ReturnType<typeof createNetworkSwitchFixture>, steps: { readonly beforeSwitch?: () => Promise<void>, readonly whileSwitching?: () => Promise<void> } = {}) {
	await acceptTransactionOnFirstEndpoint(fixture)
	const restoreSendMessage = openVisualisationConsumer()
	try {
		await steps.beforeSwitch?.()
		// Imported once the harness has installed the extension globals that its imports require.
		const { changeActiveAddressAndChain } = await import('../../app/ts/background/activeSettings.js')
		const switching = changeActiveAddressAndChain(fixture.simulationServicesOwner, new Map(), { simulationMode: true, rpcNetwork: otherEndpointNetwork })
		await steps.whileSwitching?.()
		await switching
		// The switch's refresh starts after the transition settles and runs in the background, while the consumer is still open.
		await waitForBackgroundTasks()
	} finally {
		restoreSendMessage()
	}
	const otherEndpointVisualisation = await getPopupVisualisationForDisplay()
	assert.equal(otherEndpointVisualisation.simulationUpdatingState, 'done')
	assert.equal(otherEndpointVisualisation.simulationResultState, 'done')
	if (otherEndpointVisualisation.simulationState.kind !== 'simulated') throw new Error('Expected a simulated visualisation')
	assert.equal(otherEndpointVisualisation.simulationState.value.rpcNetwork.httpsRpc, otherEndpointNetwork.httpsRpc)
	assert.deepEqual(otherEndpointVisualisation.simulationState.value.simulationStateInput.map((block) => block.transactions.length), [1])
	return otherEndpointVisualisation
}

async function assertOtherEndpointVisualisationKept(fixture: ReturnType<typeof createNetworkSwitchFixture>, otherEndpointVisualisation: CompleteVisualizedSimulation) {
	assert.deepEqual(await getPopupVisualisationForDisplay(), otherEndpointVisualisation)
	assert.equal(fixture.getFirstEndpointSimulations(), 0, 'The stack was simulated with the services of the previously selected endpoint')
	const lastPublication = browserMock.sentMessages.filter((message) => message.method === 'popup_simulation_state_changed').at(-1)
	assert.deepEqual(lastPublication?.data, { visualizedSimulatorState: modules.serialize(CompleteVisualizedSimulation, otherEndpointVisualisation) })
}

// A finished visualisation for another block, so a refresh's unchanged-input check reads the block number and then decides to refresh.
async function storeVisualisationForAnotherBlock() {
	await setStoredPopupVisualisationState({
		...createPassthroughCompleteVisualizedSimulation(7, 'done'),
		simulationState: toResolvedSimulationState({
			success: true,
			simulationStateInput: [],
			simulatedBlocks: [],
			blockNumber: 100n,
			blockTimestamp: new Date('2024-01-01T00:00:00.000Z'),
			baseFeePerGas: 1n,
			simulationConductedTimestamp: new Date('2024-01-01T00:00:00.000Z'),
			rpcNetwork: fakeRpcNetwork,
		}),
		visualizedSimulationState: { success: true, visualizedBlocks: [] },
	})
}

// Starts a first-endpoint refresh and waits until its unchanged-input check holds on the block number. The refresh is wrapped so awaiting this helper does not wait for it.
async function startFirstEndpointRefreshHeldInUnchangedInputCheck(fixture: ReturnType<typeof createNetworkSwitchFixture>) {
	await storeVisualisationForAnotherBlock()
	fixture.holdNextFirstEndpointBlockNumber()
	const refresh = updatePopupVisualisationIfNeeded(fixture.firstEndpointServices.ethereum, fixture.firstEndpointServices.tokenPriceService, { skipIfUnchanged: true })
	await fixture.firstEndpointReadsBlockNumber
	return { refresh }
}

test('a refresh held in its unchanged-input check leaves a newly selected endpoint to the refresh of that endpoint', async () => {
	const fixture = createNetworkSwitchFixture()
	let firstEndpointRefresh: Promise<CompleteVisualizedSimulation> | undefined
	try {
		const otherEndpointVisualisation = await switchToOtherEndpointWithTransaction(fixture, {
			beforeSwitch: async () => { firstEndpointRefresh = (await startFirstEndpointRefreshHeldInUnchangedInputCheck(fixture)).refresh },
		})
		fixture.releaseFirstEndpointBlockNumber.resolve(undefined)
		assert.deepEqual(await firstEndpointRefresh, otherEndpointVisualisation)
		await assertOtherEndpointVisualisationKept(fixture, otherEndpointVisualisation)
	} finally {
		fixture.releaseAll()
	}
})

test('a refresh resuming while the newly selected endpoint is being simulated does not cancel that simulation', async () => {
	const fixture = createNetworkSwitchFixture()
	let firstEndpointRefresh: Promise<CompleteVisualizedSimulation> | undefined
	try {
		const otherEndpointVisualisation = await switchToOtherEndpointWithTransaction(fixture, {
			beforeSwitch: async () => {
				firstEndpointRefresh = (await startFirstEndpointRefreshHeldInUnchangedInputCheck(fixture)).refresh
				fixture.holdNextOtherEndpointSimulation()
			},
			// The first-endpoint refresh resumes while the other endpoint's refresh is simulating its stack. It returns without waiting for that simulation; the bounded wait keeps a refresh that instead queues behind the simulation from deadlocking the test.
			whileSwitching: async () => {
				await fixture.otherEndpointSimulates
				fixture.releaseFirstEndpointBlockNumber.resolve(undefined)
				await Promise.race([firstEndpointRefresh, new Promise((resolve) => setTimeout(resolve, 200))])
				fixture.releaseOtherEndpointSimulation.resolve(undefined)
				await firstEndpointRefresh
			},
		})
		await assertOtherEndpointVisualisationKept(fixture, otherEndpointVisualisation)
	} finally {
		fixture.releaseAll()
	}
})

test('execution with the services of a previously selected endpoint publishes nothing for the newly selected endpoint', async () => {
	const fixture = createNetworkSwitchFixture()
	const otherEndpointVisualisation = await switchToOtherEndpointWithTransaction(fixture)
	// The executor path a refresh takes after committing: its services were replaced while it waited for the semaphore.
	await updatePopupVisualisationState(fixture.firstEndpointServices.ethereum, fixture.firstEndpointServices.tokenPriceService, { throwOnUnexpectedError: true })
	await assertOtherEndpointVisualisationKept(fixture, otherEndpointVisualisation)
})

const signerOnlyNetwork: RpcNetwork = { chainId: fakeRpcNetwork.chainId, httpsRpc: undefined, name: 'Test Chain (signer only)', currencyName: 'Ether?', currencyTicker: 'ETH?', primary: false, minimized: true }

// These stale-work guard tests use an inert observer to isolate cancellation from the replacement-refresh integration tests. Selection changes that queue no refresh of their own, so nothing would replace what a refresh left behind by them publishes. A signer-only network keeps the previous services, so these services still look current to a comparison of services alone.
const selectionChangesWithoutFollowUp = [
	{
		name: 'another endpoint',
		apply: async (fixture: ReturnType<typeof createNetworkSwitchFixture>) => {
			await modules.browserStorageLocalSet({ activeRpcNetwork: otherEndpointNetwork })
			await fixture.simulationServicesOwner.update(async ({ ensureNetwork }) => ensureNetwork(otherEndpointNetwork))
		},
	},
	{ name: 'a signer-only network', apply: async () => { await modules.browserStorageLocalSet({ activeRpcNetwork: signerOnlyNetwork }) } },
	{ name: 'external-wallet signing on the same endpoint', apply: async () => { await modules.browserStorageLocalSet({ simulationMode: false }) } },
]

// A queue entry waiting in its unchanged-input check, holding the snapshot captured when it was queued. The refresh is wrapped so awaiting this helper does not wait for it.
async function startQueuedFirstEndpointRefreshHeldInUnchangedInputCheck(fixture: ReturnType<typeof createNetworkSwitchFixture>) {
	await storeVisualisationForAnotherBlock()
	fixture.holdNextFirstEndpointBlockNumber()
	const refresh = runPopupSimulationRefresh(fixture.firstEndpointServices)
	await fixture.firstEndpointReadsBlockNumber
	return { refresh }
}

const getPublications = () => browserMock.sentMessages.filter((message) => message.method === 'popup_simulation_state_changed')

async function assertRefreshLeftNoTrace(fixture: ReturnType<typeof createNetworkSwitchFixture>, visualisationBefore: CompleteVisualizedSimulation, publicationsBefore: number) {
	assert.deepEqual(await getPopupVisualisationForDisplay(), visualisationBefore)
	assert.equal(getPublications().length, publicationsBefore, 'The refresh published after the selection changed')
	assert.equal(fixture.getFirstEndpointSimulations(), 0, 'The stack was simulated for a selection that was no longer current')
}

for (const selectionChange of selectionChangesWithoutFollowUp) test(`a queue entry left behind by selecting ${ selectionChange.name } returns from its pre-abort check without publishing`, async () => {
	const fixture = createNetworkSwitchFixture({ refreshReplacements: false })
	await acceptTransactionOnFirstEndpoint(fixture)
	const restoreSendMessage = openVisualisationConsumer()
	try {
		const { refresh } = await startQueuedFirstEndpointRefreshHeldInUnchangedInputCheck(fixture)
		await selectionChange.apply(fixture)
		const visualisationBefore = await getPopupVisualisationForDisplay()
		const publicationsBefore = getPublications().length
		fixture.releaseFirstEndpointBlockNumber.resolve(undefined)
		await refresh
		await assertRefreshLeftNoTrace(fixture, visualisationBefore, publicationsBefore)
	} finally {
		fixture.releaseAll()
		restoreSendMessage()
	}
})

for (const selectionChange of selectionChangesWithoutFollowUp) test(`execution of a snapshot left behind by selecting ${ selectionChange.name } publishes nothing`, async () => {
	const fixture = createNetworkSwitchFixture({ refreshReplacements: false })
	await acceptTransactionOnFirstEndpoint(fixture)
	await storeVisualisationForAnotherBlock()
	const snapshot = await captureSimulationSnapshot()
	await selectionChange.apply(fixture)
	const visualisationBefore = await getPopupVisualisationForDisplay()
	const publicationsBefore = getPublications().length
	// The executor path a queue entry takes after passing its pre-abort check: the selection changed while it waited for the semaphore.
	await updatePopupVisualisationState(fixture.firstEndpointServices.ethereum, fixture.firstEndpointServices.tokenPriceService, { throwOnUnexpectedError: true, snapshot })
	await assertRefreshLeftNoTrace(fixture, visualisationBefore, publicationsBefore)
})

test('a queue entry for a previously selected endpoint does not cancel the refresh running for the selected endpoint', async () => {
	const fixture = createNetworkSwitchFixture({ refreshReplacements: false })
	await acceptTransactionOnFirstEndpoint(fixture)
	const restoreSendMessage = openVisualisationConsumer()
	try {
		const { refresh: queueEntry } = await startQueuedFirstEndpointRefreshHeldInUnchangedInputCheck(fixture)
		await modules.browserStorageLocalSet({ activeRpcNetwork: otherEndpointNetwork })
		await fixture.simulationServicesOwner.update(async ({ ensureNetwork }) => ensureNetwork(otherEndpointNetwork))
		const otherEndpointServices = fixture.simulationServicesOwner.getCurrent()
		fixture.holdNextOtherEndpointSimulation()
		const otherEndpointRefresh = updatePopupVisualisationIfNeeded(otherEndpointServices.ethereum, otherEndpointServices.tokenPriceService)
		await fixture.otherEndpointSimulates
		// The entry returns without waiting for that simulation; the bounded wait keeps an entry that instead queues behind the simulation from deadlocking the test.
		fixture.releaseFirstEndpointBlockNumber.resolve(undefined)
		await Promise.race([queueEntry, new Promise((resolve) => setTimeout(resolve, 200))])
		fixture.releaseOtherEndpointSimulation.resolve(undefined)
		await otherEndpointRefresh
		await queueEntry
		assert.equal(fixture.getOtherEndpointCancelledRequests(), 0, 'The queue entry cancelled the refresh of the selected endpoint')
		const stored = await getPopupVisualisationForDisplay()
		assert.equal(stored.simulationUpdatingState, 'done')
		assert.equal(stored.simulationResultState, 'done')
		if (stored.simulationState.kind !== 'simulated') throw new Error('Expected a simulated visualisation')
		assert.equal(stored.simulationState.value.rpcNetwork.httpsRpc, otherEndpointNetwork.httpsRpc)
		assert.equal(fixture.getFirstEndpointSimulations(), 0, 'The stack was simulated with the services of the previously selected endpoint')
	} finally {
		fixture.releaseAll()
		restoreSendMessage()
	}
})

test('a queue entry for a previously selected endpoint publishes nothing after a switch to external-wallet signing, which queues no refresh', async () => {
	const fixture = createNetworkSwitchFixture()
	await acceptTransactionOnFirstEndpoint(fixture)
	const restoreSendMessage = openVisualisationConsumer()
	try {
		const { refresh } = await startQueuedFirstEndpointRefreshHeldInUnchangedInputCheck(fixture)
		// Imported once the harness has installed the extension globals that its imports require.
		const { changeActiveAddressAndChain } = await import('../../app/ts/background/activeSettings.js')
		await changeActiveAddressAndChain(fixture.simulationServicesOwner, new Map(), { simulationMode: false, rpcNetwork: otherEndpointNetwork })
		const visualisationBefore = await getPopupVisualisationForDisplay()
		const publicationsBefore = getPublications().length
		fixture.releaseFirstEndpointBlockNumber.resolve(undefined)
		await refresh
		await assertRefreshLeftNoTrace(fixture, visualisationBefore, publicationsBefore)
	} finally {
		fixture.releaseAll()
		restoreSendMessage()
	}
})

// A finished visualisation of the stack as it is stored now, so a refresh for that stack finds nothing to do.
async function storeVisualisationOfCurrentStack(ethereum: SimulationServices['ethereum']) {
	const snapshot = await captureSimulationSnapshot()
	await setStoredPopupVisualisationState({
		...createPassthroughCompleteVisualizedSimulation(7, 'done', snapshot.richAddresses.length),
		simulationState: toResolvedSimulationState({
			success: true,
			simulationStateInput: (await buildSimulationInput(snapshot)).simulationStateInput,
			simulatedBlocks: [],
			blockNumber: await ethereum.getBlockNumber(undefined),
			blockTimestamp: new Date('2024-01-01T00:00:00.000Z'),
			baseFeePerGas: 1n,
			simulationConductedTimestamp: new Date('2024-01-01T00:00:00.000Z'),
			rpcNetwork: fakeRpcNetwork,
		}),
		visualizedSimulationState: { success: true, visualizedBlocks: [] },
	})
}

for (const entryPoint of olderRefreshEntryPoints) test(`${ entryPoint.name } does not skip as unchanged when a transaction is accepted while it reads the block number`, async () => {
	const fixture = createNetworkSwitchFixture()
	await modules.browserStorageLocalSet({ simulationMode: true, activeRpcNetwork: fakeRpcNetwork })
	const { ethereum, tokenPriceService } = fixture.firstEndpointServices
	await storeVisualisationOfCurrentStack(ethereum)
	const restoreSendMessage = openVisualisationConsumer()
	try {
		fixture.holdNextFirstEndpointBlockNumber()
		const refresh = entryPoint.start(fixture.firstEndpointServices)
		await fixture.firstEndpointReadsBlockNumber
		// The accept finds no consumer open, so only the held refresh can publish the accepted transaction.
		restoreSendMessage()
		await modules.resolvePendingTransactionOrMessage(ethereum, tokenPriceService, new Map(), await createAcceptForRefreshRace())
		fixture.releaseFirstEndpointBlockNumber.resolve(undefined)
		await refresh
	} finally {
		fixture.releaseAll()
		restoreSendMessage()
	}
	const stored = await getPopupVisualisationForDisplay()
	if (stored.simulationState.kind !== 'simulated') throw new Error('Expected a simulated visualisation')
	assert.deepEqual(stored.simulationState.value.simulationStateInput.map((block) => block.transactions.length), [1])
})

test('a queue entry publishes a stack edit made after it was queued, even when the stack it was queued with is unchanged', async () => {
	await modules.browserStorageLocalSet({ simulationMode: true, activeRpcNetwork: fakeRpcNetwork })
	const ethereum = new modules.EthereumClientService(fakeRequestHandler, async () => undefined, async () => undefined, fakeRpcNetwork)
	const tokenPriceService = new modules.TokenPriceService(ethereum, 60_000)
	// A finished visualisation of the stack the entry is queued with, so only an input built after the edit shows anything to do.
	await storeVisualisationOfCurrentStack(ethereum)

	const entryProbesConsumer = new Future<void>()
	const releaseEntry = new Future<void>()
	let consumerProbes = 0
	const originalSendMessage = browser.runtime.sendMessage
	browser.runtime.sendMessage = async message => {
		if (typeof message === 'object' && message !== null && 'method' in message && message.method === 'popup_isSimulationVisualizerOpen') {
			// Only the entry finds a consumer open, so the accept below edits the stack without refreshing it.
			const isEntry = consumerProbes++ === 0
			if (isEntry) {
				entryProbesConsumer.resolve(undefined)
				await releaseEntry
			}
			return { method: 'popup_isSimulationVisualizerOpen', data: { isOpen: isEntry } }
		}
		return await originalSendMessage(message)
	}
	try {
		const queueEntry = runPopupSimulationRefresh({ ethereum, tokenPriceService })
		await entryProbesConsumer
		await modules.resolvePendingTransactionOrMessage(ethereum, tokenPriceService, new Map(), await createAcceptForRefreshRace())
		assert.equal((await modules.getInterceptorTransactionStack()).operations.length, 1)
		releaseEntry.resolve(undefined)
		await queueEntry
	} finally {
		releaseEntry.resolve(undefined)
		browser.runtime.sendMessage = originalSendMessage
	}

	const stored = await getPopupVisualisationForDisplay()
	if (stored.simulationState.kind !== 'simulated') throw new Error('Expected a simulated visualisation')
	assert.deepEqual(stored.simulationState.value.simulationStateInput.map((block) => block.transactions.length), [1])
})

// Replacing an RPC list that held the selected entry with one whose primary entry for the chain is another endpoint reconciles the selection to that entry, and the transition installs its services.
async function replaceRpcListWithOtherEndpointAsPrimary(fixture: ReturnType<typeof createNetworkSwitchFixture>) {
	// Imported once the harness has installed the extension globals that their imports require.
	const { setNewRpcList } = await import('../../app/ts/background/popupMessageHandlers/settings.js')
	const { getRpcList } = await import('../../app/ts/background/rpcListStorage.js')
	if (!(await getRpcList()).some((entry) => entry.httpsRpc === fakeRpcNetwork.httpsRpc)) await modules.browserStorageLocalSet({ rpcEntries: [fakeRpcNetwork] })
	await setNewRpcList(fixture.simulationServicesOwner, new Map(), { method: 'popup_set_rpc_list', data: [{ ...otherEndpointNetwork, primary: true }] })
}

async function assertOtherEndpointPublishedTransaction() {
	// Settings transitions start their refresh in the background.
	await waitForBackgroundTasks()
	const stored = await getPopupVisualisationForDisplay()
	assert.equal(stored.simulationUpdatingState, 'done')
	assert.equal(stored.simulationResultState, 'done')
	if (stored.simulationState.kind !== 'simulated') throw new Error('Expected a simulated visualisation')
	assert.equal(stored.simulationState.value.rpcNetwork.httpsRpc, otherEndpointNetwork.httpsRpc)
	assert.deepEqual(stored.simulationState.value.simulationStateInput.map((block) => block.transactions.length), [1])
	assert.deepEqual(getPublications().at(-1)?.data, { visualizedSimulatorState: modules.serialize(CompleteVisualizedSimulation, stored) })
}

test('a popup refresh with the services installed by replacing the RPC list simulates and publishes on the reconciled network', async () => {
	const fixture = createNetworkSwitchFixture()
	await acceptTransactionOnFirstEndpoint(fixture)
	const restoreSendMessage = openVisualisationConsumer()
	try {
		await replaceRpcListWithOtherEndpointAsPrimary(fixture)
		const { requireSettingsWithReadableNetwork } = await import('../../app/ts/background/settings.js')
		assert.equal((await requireSettingsWithReadableNetwork()).activeRpcNetwork.httpsRpc, otherEndpointNetwork.httpsRpc)
		// The reset queues the refresh for the services it installed.
		await assertOtherEndpointPublishedTransaction()
		const services = fixture.simulationServicesOwner.getCurrent()
		await updatePopupVisualisationIfNeeded(services.ethereum, services.tokenPriceService, { invalidateOldState: true })
		await assertOtherEndpointPublishedTransaction()
		assert.equal(fixture.getFirstEndpointSimulations(), 0, 'The stack was simulated with the replaced services')
	} finally {
		fixture.releaseAll()
		restoreSendMessage()
	}
})

// Every way the background replaces the installed services: replacing the RPC list, which reconciles the selected entry, and selecting another endpoint.
const serviceResets = [
	{ name: 'replacing the RPC list', apply: replaceRpcListWithOtherEndpointAsPrimary },
	{
		name: 'selecting another endpoint',
		apply: async (fixture: ReturnType<typeof createNetworkSwitchFixture>) => {
			const { changeActiveAddressAndChain } = await import('../../app/ts/background/activeSettings.js')
			await changeActiveAddressAndChain(fixture.simulationServicesOwner, new Map(), { simulationMode: true, rpcNetwork: otherEndpointNetwork })
		},
	},
]

for (const serviceReset of serviceResets) test(`after ${ serviceReset.name }, a refresh still holding the replaced services steps aside and the installed services publish`, async () => {
	const fixture = createNetworkSwitchFixture()
	await acceptTransactionOnFirstEndpoint(fixture)
	const restoreSendMessage = openVisualisationConsumer()
	try {
		const { refresh } = await startFirstEndpointRefreshHeldInUnchangedInputCheck(fixture)
		await serviceReset.apply(fixture)
		await assertOtherEndpointPublishedTransaction()
		const publicationsBefore = getPublications().length
		fixture.releaseFirstEndpointBlockNumber.resolve(undefined)
		await refresh
		assert.equal(getPublications().length, publicationsBefore, 'The refresh holding the replaced services published')
		assert.equal(fixture.getFirstEndpointSimulations(), 0, 'The stack was simulated with the replaced services')
		await assertOtherEndpointPublishedTransaction()
	} finally {
		fixture.releaseAll()
		restoreSendMessage()
	}
})

test('a reset landing while the execution guard reads the settings stops the replaced services from simulating', async () => {
	const fixture = createNetworkSwitchFixture()
	await acceptTransactionOnFirstEndpoint(fixture)
	const snapshot = await captureSimulationSnapshot()
	const guardReadsSettings = new Future<void>()
	const releaseGuardRead = new Future<void>()
	let holdNextSettingsRead = true
	// With a supplied snapshot, the execution guard is the first settings read: building the input reads only the stack and block time settings.
	browserMock.setStorageGetHandler(async (keys, readStoredItems) => {
		if (holdNextSettingsRead && Array.isArray(keys) && keys.includes('activeRpcNetwork')) {
			holdNextSettingsRead = false
			guardReadsSettings.resolve(undefined)
			await releaseGuardRead
		}
		return readStoredItems()
	})
	const restoreSendMessage = openVisualisationConsumer()
	try {
		const execution = updatePopupVisualisationState(fixture.firstEndpointServices.ethereum, fixture.firstEndpointServices.tokenPriceService, { throwOnUnexpectedError: true, snapshot })
		await guardReadsSettings
		// The replacement's own refresh waits for the semaphore this execution holds, so only the reset itself is awaited here.
		const replacing = replaceRpcListWithOtherEndpointAsPrimary(fixture)
		await fixture.otherEndpointInstalled
		releaseGuardRead.resolve(undefined)
		await execution
		await replacing
		assert.equal(fixture.getFirstEndpointSimulations(), 0, 'The replaced services simulated after the reset')
		await assertOtherEndpointPublishedTransaction()
	} finally {
		releaseGuardRead.resolve(undefined)
		fixture.releaseAll()
		restoreSendMessage()
	}
})

test('a refresh resuming from its pre-abort settings read after a reset does not cancel the refresh running on the replacement services', async () => {
	const fixture = createNetworkSwitchFixture()
	await acceptTransactionOnFirstEndpoint(fixture)
	const snapshot = await captureSimulationSnapshot()
	const guardReadsSettings = new Future<void>()
	const releaseGuardRead = new Future<void>()
	let holdNextSettingsRead = true
	// With a supplied snapshot and invalidation, which skips the unchanged-input check, the pre-abort guard is the first settings read.
	browserMock.setStorageGetHandler(async (keys, readStoredItems) => {
		if (holdNextSettingsRead && Array.isArray(keys) && keys.includes('activeRpcNetwork')) {
			holdNextSettingsRead = false
			guardReadsSettings.resolve(undefined)
			await releaseGuardRead
		}
		return readStoredItems()
	})
	const restoreSendMessage = openVisualisationConsumer()
	try {
		// The call an older queue entry makes with the snapshot it was queued with.
		const olderRefresh = updatePopupVisualisationIfNeeded(fixture.firstEndpointServices.ethereum, fixture.firstEndpointServices.tokenPriceService, { invalidateOldState: true, snapshot })
		await guardReadsSettings
		// The reset queues the refresh for the replacement services, held here while it simulates.
		fixture.holdNextOtherEndpointSimulation()
		const replacing = replaceRpcListWithOtherEndpointAsPrimary(fixture)
		await fixture.otherEndpointSimulates
		releaseGuardRead.resolve(undefined)
		// The older refresh returns without waiting for that simulation; the bounded wait keeps one that instead queues behind it from deadlocking the test.
		await Promise.race([olderRefresh, new Promise((resolve) => setTimeout(resolve, 200))])
		fixture.releaseOtherEndpointSimulation.resolve(undefined)
		await replacing
		await olderRefresh
		assert.equal(fixture.getOtherEndpointCancelledRequests(), 0, 'The older refresh cancelled the refresh running on the replacement services')
		assert.equal(fixture.getFirstEndpointSimulations(), 0, 'The replaced services simulated after the reset')
		await assertOtherEndpointPublishedTransaction()
	} finally {
		releaseGuardRead.resolve(undefined)
		fixture.releaseAll()
		restoreSendMessage()
	}
})

for (const replaceServices of [false, true]) test(`a refresh invalidated before ordinary signer mode publishes a terminal empty view (services replaced: ${ replaceServices })`, async () => {
	const fixture = createNetworkSwitchFixture()
	await acceptTransactionOnFirstEndpoint(fixture)
	const snapshot = await captureSimulationSnapshot()
	const restoreConsumer = openVisualisationConsumer()
	const originalSend = browser.runtime.sendMessage
	let switched = false
	browser.runtime.sendMessage = async (message) => {
		if (!switched && isRecord(message) && message.method === 'popup_simulation_state_changed' && isRecord(message.data)) {
			const parsed = CompleteVisualizedSimulation.safeParse(message.data.visualizedSimulatorState)
			if (parsed.success && parsed.value.simulationResultState === 'invalid') {
				switched = true
				await modules.browserStorageLocalSet({ simulationMode: false, useSignersAddressAsActiveAddress: true, activeSigningSafeAddress: undefined })
				if (replaceServices) await fixture.simulationServicesOwner.update(async ({ ensureNetwork }) => { ensureNetwork(otherEndpointNetwork) })
			}
		}
		return await originalSend(message)
	}
	try {
		await updatePopupVisualisationIfNeeded(fixture.firstEndpointServices.ethereum, fixture.firstEndpointServices.tokenPriceService, { snapshot, invalidateOldState: true })
		assert.equal(switched, true)
		const stored = await getPopupVisualisationForDisplay()
		assert.equal(stored.simulationUpdatingState, 'done')
		assert.equal(stored.simulationResultState, 'done')
		assert.equal(stored.simulationState.kind, 'passthrough')
		assert.deepEqual(getPublications().at(-1)?.data, { visualizedSimulatorState: modules.serialize(CompleteVisualizedSimulation, stored) })
	} finally {
		browser.runtime.sendMessage = originalSend
		restoreConsumer()
		fixture.releaseAll()
	}
})

test('a failed observer queued behind execution cannot publish after its services are replaced', async () => {
	const fixture = createNetworkSwitchFixture({ refreshReplacements: false })
	await acceptTransactionOnFirstEndpoint(fixture)
	const snapshot = await captureSimulationSnapshot()
	const before = await getPopupVisualisationForDisplay()
	const publicationsBefore = getPublications().length
	const blocked = new Future<void>()
	const release = new Future<void>()
	let held = false
	browserMock.setStorageGetHandler(async (keys, readStoredItems) => {
		if (!held && Array.isArray(keys) && keys.includes('activeRpcNetwork')) {
			held = true
			blocked.resolve(undefined)
			await release
		}
		return readStoredItems()
	})
	const executing = updatePopupVisualisationState(fixture.firstEndpointServices.ethereum, fixture.firstEndpointServices.tokenPriceService, { snapshot })
	let failure: Promise<void> | undefined
	try {
		await blocked
		const { refreshAfterSimulationServicesUpdate } = await import('../../app/ts/background/simulationServiceRefresh.js')
		failure = refreshAfterSimulationServicesUpdate(fixture.firstEndpointServices, { status: 'failed', error: new Error('Old update failed'), replacement: 'failed' })
		await fixture.simulationServicesOwner.update(async ({ ensureNetwork }) => {
			await modules.browserStorageLocalSet({ simulationMode: false, useSignersAddressAsActiveAddress: true, activeSigningSafeAddress: undefined, activeRpcNetwork: otherEndpointNetwork })
			ensureNetwork(otherEndpointNetwork)
		})
		release.resolve(undefined)
		await executing
		await failure
		assert.deepEqual(await getPopupVisualisationForDisplay(), before)
		assert.equal(getPublications().length, publicationsBefore)
	} finally {
		release.resolve(undefined)
		browserMock.setStorageGetHandler(undefined)
		await Promise.all([executing, failure])
		fixture.releaseAll()
	}
})

for (const replaceServices of [false, true]) test(`a committed transition still refreshes after a later notification fails (services replaced: ${ replaceServices })`, async () => {
	const fixture = createNetworkSwitchFixture()
	await acceptTransactionOnFirstEndpoint(fixture)
	const restoreConsumer = openVisualisationConsumer()
	const notificationError = new Error('Account notification failed')
	try {
		await updatePopupVisualisationIfNeeded(fixture.firstEndpointServices.ethereum, fixture.firstEndpointServices.tokenPriceService, { invalidateOldState: true })
		const simulationsBefore = fixture.getFirstEndpointSimulations()
		await assert.rejects(fixture.simulationServicesOwner.update(async ({ ensureNetwork, requestRefresh }) => {
			await modules.updateInterceptorTransactionStack((stack) => ({ operations: [{ type: 'TimeManipulation', blockTimeManipulation: { type: 'AddToTimestamp', deltaToAdd: 1n, deltaUnit: 'Seconds' } }, ...stack.operations] }))
			if (replaceServices) ensureNetwork(otherEndpointNetwork)
			else requestRefresh()
			throw notificationError
		}), (error) => error === notificationError)
		// The observer starts the refresh in the background, so the update settles before that refresh does.
		await waitForBackgroundTasks()
		const stored = await getPopupVisualisationForDisplay()
		assert.equal(stored.simulationUpdatingState, 'done')
		assert.equal(stored.simulationResultState, 'done')
		if (!replaceServices) assert.ok(fixture.getFirstEndpointSimulations() > simulationsBefore, 'The requested refresh was lost after the notification failure')
		if (stored.simulationState.kind !== 'simulated') throw new Error('Expected the committed input to be simulated')
		assert.deepEqual(stored.simulationState.value.simulationStateInput.map((block) => block.transactions.length), [0, 1])
		assert.equal(fixture.simulationServicesOwner.getCurrent().ethereum.getRpcEntry().httpsRpc, replaceServices ? otherEndpointNetwork.httpsRpc : fakeRpcNetwork.httpsRpc)
	} finally {
		restoreConsumer()
		fixture.releaseAll()
	}
})

test('a stack edit that resumes after its services were replaced neither invalidates nor supersedes the replacement refresh', async () => {
	const fixture = createNetworkSwitchFixture()
	await acceptTransactionOnFirstEndpoint(fixture)
	const restoreSendMessage = openVisualisationConsumer()
	const editWritten = new Future<void>()
	const resumeEdit = new Future<void>()
	let holdNextEdit = true
	// The edit is stored, then its handler waits before starting its refresh with the services it was handed.
	browserMock.setStorageSetHandler(async (items, writeStoredItems) => {
		writeStoredItems()
		if (holdNextEdit && 'preSimulationBlockTimeManipulation' in items) {
			holdNextEdit = false
			editWritten.resolve(undefined)
			await resumeEdit
		}
	})
	try {
		const { changePreSimulationBlockTimeManipulation } = await import('../../app/ts/background/popupMessageHandlers.js')
		const { getPreSimulationBlockTimeManipulation } = await import('../../app/ts/background/settings.js')
		const edit = changePreSimulationBlockTimeManipulation(fixture.firstEndpointServices.ethereum, fixture.firstEndpointServices.tokenPriceService, { method: 'popup_changePreSimulationBlockTimeManipulation', data: { blockTimeManipulation: await getPreSimulationBlockTimeManipulation() } })
		await editWritten
		const { changeActiveAddressAndChain } = await import('../../app/ts/background/activeSettings.js')
		await changeActiveAddressAndChain(fixture.simulationServicesOwner, new Map(), { simulationMode: true, rpcNetwork: otherEndpointNetwork })
		await assertOtherEndpointPublishedTransaction()
		const replacementResult = await getPopupVisualisationForDisplay()
		const publicationsBefore = getPublications().length
		resumeEdit.resolve(undefined)
		await edit
		await waitForBackgroundTasks()
		assert.deepEqual(await getPopupVisualisationForDisplay(), replacementResult, 'The edit holding the replaced services changed the replacement result')
		assert.equal(getPublications().length, publicationsBefore, 'The edit holding the replaced services published')
		assert.equal(fixture.getFirstEndpointSimulations(), 0, 'The stack was simulated with the replaced services')
	} finally {
		resumeEdit.resolve(undefined)
		browserMock.setStorageSetHandler(undefined)
		fixture.releaseAll()
		restoreSendMessage()
	}
})

test('a stack edit held before its write while services are replaced hands its refresh to the replacement services', async () => {
	const fixture = createNetworkSwitchFixture()
	await acceptTransactionOnFirstEndpoint(fixture)
	const restoreSendMessage = openVisualisationConsumer()
	const editStarted = new Future<void>()
	const resumeEdit = new Future<void>()
	let holdNextEdit = true
	// The handler waits before storing its edit, so the replacement's refresh reads the stack without it.
	browserMock.setStorageSetHandler(async (items, writeStoredItems) => {
		if (holdNextEdit && 'preSimulationBlockTimeManipulation' in items) {
			holdNextEdit = false
			editStarted.resolve(undefined)
			await resumeEdit
		}
		writeStoredItems()
	})
	const editedDelay = { type: 'AddToTimestamp' as const, deltaToAdd: 777n, deltaUnit: 'Seconds' as const }
	try {
		const { changePreSimulationBlockTimeManipulation } = await import('../../app/ts/background/popupMessageHandlers.js')
		const edit = changePreSimulationBlockTimeManipulation(fixture.firstEndpointServices.ethereum, fixture.firstEndpointServices.tokenPriceService, { method: 'popup_changePreSimulationBlockTimeManipulation', data: { blockTimeManipulation: editedDelay } })
		await editStarted
		const { changeActiveAddressAndChain } = await import('../../app/ts/background/activeSettings.js')
		await changeActiveAddressAndChain(fixture.simulationServicesOwner, new Map(), { simulationMode: true, rpcNetwork: otherEndpointNetwork })
		await assertOtherEndpointPublishedTransaction()
		const replacementResult = await getPopupVisualisationForDisplay()
		if (replacementResult.simulationState.kind !== 'simulated') throw new Error('Expected a simulated visualisation')
		assert.notDeepEqual(replacementResult.simulationState.value.simulationStateInput[0]?.blockTimeManipulation, editedDelay, 'The replacement refresh must have read the stack before the edit')
		resumeEdit.resolve(undefined)
		await edit
		await assertOtherEndpointPublishedTransaction()
		const handedOff = await getPopupVisualisationForDisplay()
		if (handedOff.simulationState.kind !== 'simulated') throw new Error('Expected a simulated visualisation')
		assert.ok(handedOff.simulationId > replacementResult.simulationId, 'The edited stack was not simulated again')
		assert.deepEqual(handedOff.simulationState.value.simulationStateInput[0]?.blockTimeManipulation, editedDelay)
		assert.equal(fixture.getFirstEndpointSimulations(), 0, 'The stack was simulated with the replaced services')
	} finally {
		resumeEdit.resolve(undefined)
		browserMock.setStorageSetHandler(undefined)
		fixture.releaseAll()
		restoreSendMessage()
	}
})

test('a background refresh that cannot read the stack leaves the stored visualisation in place', async () => {
	const fixture = createNetworkSwitchFixture()
	await modules.browserStorageLocalSet({ simulationMode: true, activeRpcNetwork: fakeRpcNetwork })
	await storeVisualisationOfCurrentStack(fixture.firstEndpointServices.ethereum)
	const visualisationBefore = await getPopupVisualisationForDisplay()
	const publicationsBefore = getPublications().length
	const unreadableStack = new Error('Stack storage unavailable')
	browserMock.setStorageGetHandler(async (keys, readStoredItems) => {
		if (JSON.stringify(keys).includes('interceptorTransactionStack')) throw unreadableStack
		return readStoredItems()
	})
	try {
		await assert.rejects(startPopupSimulationRefreshInBackground({ ...fixture.firstEndpointServices, invalidateOldState: true }), (error) => error === unreadableStack)
	} finally {
		browserMock.setStorageGetHandler(undefined)
	}
	assert.deepEqual(await getPopupVisualisationForDisplay(), visualisationBefore)
	assert.equal(getPublications().length, publicationsBefore, 'The refresh published before it could read the stack')
})

// A background edit publishes its updating state when prepared, then its queued execution is held at the consumer probe while the selection changes to external-wallet signing without a Gnosis Safe, which shows no stack and queues no refresh of its own.
for (const newerRefreshTakesOver of [false, true]) test(`a queued background edit left behind by external-wallet signing ${ newerRefreshTakesOver ? 'leaves newer work in place' : 'finishes as a terminal empty view' }`, async () => {
	const fixture = createNetworkSwitchFixture()
	await acceptTransactionOnFirstEndpoint(fixture)
	const restoreConsumer = openVisualisationConsumer()
	const consumerOpenSend = browser.runtime.sendMessage
	const probeHeld = new Future<void>()
	const releaseProbe = new Future<void>()
	let holdNextProbe = true
	browser.runtime.sendMessage = async (message) => {
		if (holdNextProbe && isRecord(message) && message.method === 'popup_isSimulationVisualizerOpen') {
			holdNextProbe = false
			probeHeld.resolve(undefined)
			await releaseProbe
		}
		return await consumerOpenSend(message)
	}
	try {
		const { changePreSimulationBlockTimeManipulation } = await import('../../app/ts/background/popupMessageHandlers.js')
		await changePreSimulationBlockTimeManipulation(fixture.firstEndpointServices.ethereum, fixture.firstEndpointServices.tokenPriceService, { method: 'popup_changePreSimulationBlockTimeManipulation', data: { blockTimeManipulation: { type: 'AddToTimestamp', deltaToAdd: 30n, deltaUnit: 'Seconds' } } })
		const prepared = await getPopupVisualisationForDisplay()
		assert.deepEqual([prepared.simulationUpdatingState, prepared.simulationResultState], ['updating', 'invalid'])
		await probeHeld
		await modules.browserStorageLocalSet({ simulationMode: false, useSignersAddressAsActiveAddress: true, activeSigningSafeAddress: undefined })
		if (newerRefreshTakesOver) {
			const { publishPendingPopupVisualisation } = await import('../../app/ts/background/popupVisualisationUpdater.js')
			await publishPendingPopupVisualisation(true)
		}
		const beforeRelease = await getPopupVisualisationForDisplay()
		const publicationsBeforeRelease = getPublications().length
		releaseProbe.resolve(undefined)
		await waitForBackgroundTasks()
		const stored = await getPopupVisualisationForDisplay()
		if (newerRefreshTakesOver) {
			assert.deepEqual(stored, beforeRelease, 'The edit finished an updating state that newer work owns')
			assert.equal(getPublications().length, publicationsBeforeRelease)
		} else {
			assert.deepEqual([stored.simulationUpdatingState, stored.simulationResultState, stored.simulationState.kind], ['done', 'done', 'passthrough'])
			assert.ok(stored.simulationId > prepared.simulationId)
			assert.deepEqual(getPublications().at(-1)?.data, { visualizedSimulatorState: modules.serialize(CompleteVisualizedSimulation, stored) })
		}
		assert.equal(fixture.getFirstEndpointSimulations(), 0, 'The stack was simulated for a selection that shows none')
	} finally {
		releaseProbe.resolve(undefined)
		browser.runtime.sendMessage = consumerOpenSend
		restoreConsumer()
		fixture.releaseAll()
	}
})
