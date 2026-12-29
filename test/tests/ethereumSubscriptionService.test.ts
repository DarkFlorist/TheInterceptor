import * as assert from 'node:assert'
import { describe, spyOn, test } from 'bun:test'
import { createExecutionSimulationState, mockSignTransaction } from '../../app/ts/simulation/services/SimulationModeEthereumClientService.js'
import { DEFAULT_BLOCK_MANIPULATION } from '../../app/ts/config/defaults.js'
import { InterceptorMessageToInpage } from '../../app/ts/types/interceptor-messages.js'
import { EthereumSubscriptionsAndFilters, PASSTHROUGH_STATE, toResolvedExecutionSimulationState } from '../../app/ts/types/visualizer-types.js'
import { METAMASK_ERROR_METHOD_NOT_SUPPORTED_BY_PROVIDER, NEW_BLOCK_ABORT } from '../../app/ts/utils/constants.js'
import { JsonRpcResponseError } from '../../app/ts/utils/errors.js'
import type { EthGetLogsResponse } from '../../app/ts/types/JsonRpc-types.js'
import type { SubscriptionChange } from '../../app/ts/simulation/services/EthereumSubscriptionService.js'
import { requireDefined } from '../harness/assertions.js'
import { createMockPort } from '../harness/browserMock.js'
import { createPerTestBrowserMockInstaller } from '../harness/perTest.js'
import { withSilencedConsole } from './consoleSilence.js'
import { blockNumber, createSimulationModeTestContext, exampleTransaction } from './simulationModeEthereumClientServiceTestHelpers.js'

const installBrowserMock = createPerTestBrowserMockInstaller()

// A website port whose posted messages are parsed and collected like the inpage script would receive them.
const createCollectingWebsitePort = (postedMessages: InterceptorMessageToInpage[]) => createMockPort({
	onPostMessage: (message) => { postedMessages.push(InterceptorMessageToInpage.parse(message)) },
}).port

const createConnectionsForSocket = (socket: { readonly tabId: number, readonly connectionName: bigint }, port: browser.runtime.Port) => new Map([
	[socket.tabId, {
		connections: {
			[`${ socket.tabId }-0x${ socket.connectionName.toString(16) }`]: { port, socket, websiteOrigin: 'test', approved: true, wantsToConnect: false },
		},
	}],
])

// Saves only the change. Saving it together with a website's reply is up to the request handlers.
const saveChange = async <Result>(change: SubscriptionChange<Result>) => {
	const { updateEthereumSubscriptionsAndFilters } = await import('../../app/ts/background/ethereumSubscriptionStorage.js')
	const results: Result[] = []
	await updateEthereumSubscriptionsAndFilters((previous) => {
		const { subscriptions, result } = change(previous)
		results.push(result)
		return subscriptions
	})
	return requireDefined(results[0], 'subscription change result')
}

async function loadModules() {
	return {
		...await import('../../app/ts/background/ethereumSubscriptionStorage.js'),
		...await import('../../app/ts/simulation/services/EthereumSubscriptionService.js'),
		...await import('../../app/ts/background/errorDiagnosticsStorage.js'),
	}
}

const createEthereum = () => createSimulationModeTestContext().ethereum
const createSimulationInput = (gas: bigint, nonce: bigint, transactionIdentifier: bigint) => [{
	stateOverrides: {},
	transactions: [{
		signedTransaction: mockSignTransaction({
			...exampleTransaction,
			gas,
			nonce,
		}),
		website: { websiteOrigin: 'test', icon: undefined, title: undefined },
		created: new Date(),
		originalRequestParameters: { method: 'eth_sendTransaction', params: [{}]},
		transactionIdentifier,
	}],
	signedMessages: [],
	blockTimeManipulation: { type: 'AddToTimestamp', deltaToAdd: 12n, deltaUnit: 'Seconds' },
	simulateWithZeroBaseFee: false,
}] as const

describe('EthereumSubscriptionService', () => {
	test('unsupported subscription types reject with a provider JSON-RPC error without storing anything', async () => {
		installBrowserMock()
		const { createEthereumSubscription, getEthereumSubscriptionsAndFilters, updateEthereumSubscriptionsAndFilters } = await loadModules()
		const socket = { tabId: 1, connectionName: 1n }

		await updateEthereumSubscriptionsAndFilters(() => [])
		for (const subscriptionType of ['logs', 'newPendingTransactions'] as const) {
			await assert.rejects(
				createEthereumSubscription({ method: 'eth_subscribe', params: [subscriptionType] }, socket, saveChange),
				(error: unknown) => error instanceof JsonRpcResponseError
					&& error.code === METAMASK_ERROR_METHOD_NOT_SUPPORTED_BY_PROVIDER
					&& error.message.includes(subscriptionType),
			)
		}
		assert.deepEqual(await getEthereumSubscriptionsAndFilters(), [])
	})

	test('syncing subscriptions send one false notification as their initial message, nothing on new blocks and can be unsubscribed', async () => {
		installBrowserMock()
		const { createEthereumSubscription, getEthereumSubscriptionsAndFilters, removeEthereumSubscription, sendInitialSubscriptionMessages, sendSubscriptionMessagesForNewBlock, updateEthereumSubscriptionsAndFilters } = await loadModules()
		const ethereum = createEthereum()
		const socket = { tabId: 3, connectionName: 1n } as const
		const postedMessages: InterceptorMessageToInpage[] = []
		const websiteTabConnections = createConnectionsForSocket(socket, createCollectingWebsitePort(postedMessages))

		await updateEthereumSubscriptionsAndFilters(() => [])
		const subscriptionId = await createEthereumSubscription({ method: 'eth_subscribe', params: ['syncing'] }, socket, saveChange)
		assert.deepEqual((await getEthereumSubscriptionsAndFilters()).map((subscription) => [subscription.type, subscription.subscriptionOrFilterId]), [['syncing', subscriptionId]])
		// Creating the subscription sends nothing; the caller sends the initial messages once its reply was delivered.
		assert.deepEqual(postedMessages, [])

		await sendInitialSubscriptionMessages(websiteTabConnections, socket, subscriptionId)
		const expectedSyncingNotification = {
			interceptorApproved: true,
			type: 'result',
			method: 'syncing',
			subscription: subscriptionId,
			result: { subscription: subscriptionId, result: false },
		}
		assert.deepEqual(postedMessages, [expectedSyncingNotification])

		await sendSubscriptionMessagesForNewBlock(blockNumber, ethereum, false, websiteTabConnections, async () => PASSTHROUGH_STATE)
		await sendSubscriptionMessagesForNewBlock(blockNumber + 1n, ethereum, true, websiteTabConnections, async () => PASSTHROUGH_STATE)
		assert.deepEqual(postedMessages, [expectedSyncingNotification])
		assert.deepEqual((await getEthereumSubscriptionsAndFilters()).map((subscription) => subscription.subscriptionOrFilterId), [subscriptionId])

		assert.equal(await removeEthereumSubscription(socket, subscriptionId, saveChange), true)
		assert.deepEqual(await getEthereumSubscriptionsAndFilters(), [])
	})

	test('previously stored newHeads records still parse alongside syncing records', () => {
		const storedSubscriptions = EthereumSubscriptionsAndFilters.parse([
			{ type: 'newHeads', subscriptionOrFilterId: '0x01', params: { method: 'eth_subscribe', params: ['newHeads'] }, subscriptionCreatorSocket: { tabId: 1, connectionName: '0x1' } },
			{ type: 'syncing', subscriptionOrFilterId: '0x02', params: { method: 'eth_subscribe', params: ['syncing'] }, subscriptionCreatorSocket: { tabId: 1, connectionName: '0x1' } },
		])
		assert.deepEqual(storedSubscriptions.map((subscription) => [subscription.type, subscription.subscriptionOrFilterId, subscription.subscriptionCreatorSocket.connectionName]), [['newHeads', '0x01', 1n], ['syncing', '0x02', 1n]])
	})

	test('newHeads subscriptions have no initial messages', async () => {
		installBrowserMock()
		const { createEthereumSubscription, sendInitialSubscriptionMessages, updateEthereumSubscriptionsAndFilters } = await loadModules()
		const socket = { tabId: 4, connectionName: 1n } as const
		const postedMessages: InterceptorMessageToInpage[] = []
		const websiteTabConnections = createConnectionsForSocket(socket, createCollectingWebsitePort(postedMessages))

		await updateEthereumSubscriptionsAndFilters(() => [])
		const subscriptionId = await createEthereumSubscription({ method: 'eth_subscribe', params: ['newHeads'] }, socket, saveChange)
		await sendInitialSubscriptionMessages(websiteTabConnections, socket, subscriptionId)
		assert.deepEqual(postedMessages, [])
	})

	test('removeEthereumSubscription only removes the matching socket subscription', async () => {
		installBrowserMock()
		const { getEthereumSubscriptionsAndFilters, removeEthereumSubscription, updateEthereumSubscriptionsAndFilters } = await loadModules()

		const socket = { tabId: 1, connectionName: 1n } as const
		const otherSocket = { tabId: 2, connectionName: 2n } as const
		await updateEthereumSubscriptionsAndFilters(() => ([
			{ type: 'newHeads', subscriptionOrFilterId: 'remove-me', params: { method: 'eth_subscribe', params: ['newHeads'] }, subscriptionCreatorSocket: socket },
			{ type: 'newHeads', subscriptionOrFilterId: 'keep-same-socket', params: { method: 'eth_subscribe', params: ['newHeads'] }, subscriptionCreatorSocket: socket },
			{ type: 'newHeads', subscriptionOrFilterId: 'keep-other-socket', params: { method: 'eth_subscribe', params: ['newHeads'] }, subscriptionCreatorSocket: otherSocket },
		]))

		assert.equal(await removeEthereumSubscription(socket, 'remove-me', saveChange), true)
		assert.deepEqual((await getEthereumSubscriptionsAndFilters()).map((entry) => entry.subscriptionOrFilterId), ['keep-same-socket', 'keep-other-socket'])
	})

	test('getEthFilterChanges applies the real filter payload and preserves the stored subscription list', async () => {
		installBrowserMock()
		const { getEthereumSubscriptionsAndFilters, getEthFilterChanges, updateEthereumSubscriptionsAndFilters } = await loadModules()
		const ethereum = createEthereum()

		const filterSocket = { tabId: 1, connectionName: 1n } as const
		const otherSocket = { tabId: 2, connectionName: 2n } as const

		const simulationInput = [{
			stateOverrides: {},
			transactions: [{
				signedTransaction: mockSignTransaction({
					type: '1559',
					from: 0xd8da6bf26964af9d7eed9e03e53415d37aa96045n,
					nonce: 0n,
					maxFeePerGas: 1n,
					maxPriorityFeePerGas: 1n,
					gas: 21000n,
					to: 0xda9dfa130df4de4673b89022ee50ff26f6ea73cfn,
					value: 10n,
					input: new Uint8Array(0),
					chainId: 5n,
				}),
				website: { websiteOrigin: 'test', icon: undefined, title: undefined },
				created: new Date(),
				originalRequestParameters: { method: 'eth_sendTransaction', params: [{}] },
				transactionIdentifier: 1n,
			}],
			signedMessages: [],
			blockTimeManipulation: DEFAULT_BLOCK_MANIPULATION,
			simulateWithZeroBaseFee: false,
		}] as const
		const simulationState = await createExecutionSimulationState(ethereum, undefined, simulationInput)
		if (simulationState.success === false) throw new Error('simulation unexpectedly failed')
		const matchingLog = simulationState.simulatedBlocks[0]?.simulatedTransactions[0]?.ethSimulateV1CallResult.status === 'success'
			? simulationState.simulatedBlocks[0]?.simulatedTransactions[0]?.ethSimulateV1CallResult.logs[0]
			: undefined
		if (matchingLog === undefined) throw new Error('matching simulated log missing')
		const [matchingTopic] = matchingLog.topics
		if (matchingTopic === undefined) throw new Error('matching simulated log topic missing')

		await updateEthereumSubscriptionsAndFilters(() => ([
			{
				type: 'eth_newFilter',
				subscriptionOrFilterId: 'filter-1',
				params: { method: 'eth_newFilter', params: [{ address: matchingLog.address, topics: [matchingTopic] }] },
				subscriptionCreatorSocket: filterSocket,
				calledInlastBlock: 100n,
			},
			{
				type: 'newHeads',
				subscriptionOrFilterId: 'keep-me',
				params: { method: 'eth_subscribe', params: ['newHeads'] },
				subscriptionCreatorSocket: otherSocket,
			},
		]))

		const firstChanges = await getEthFilterChanges(filterSocket, 'filter-1', ethereum, undefined, toResolvedExecutionSimulationState(simulationState), saveChange)
		assert.equal(firstChanges?.length, 1)
		assert.equal(firstChanges?.[0]?.address, matchingLog.address)

		const secondChanges = await getEthFilterChanges(filterSocket, 'filter-1', ethereum, undefined, toResolvedExecutionSimulationState(simulationState), saveChange)
		assert.deepEqual(secondChanges, [])

		const updated = await getEthereumSubscriptionsAndFilters()
		assert.equal(updated.length, 2)
		assert.equal(updated[0]?.type, 'eth_newFilter')
		if (updated[0]?.type !== 'eth_newFilter') throw new Error('Filter was not preserved')
		assert.equal(updated[0].calledInlastBlock, blockNumber + 1n)
		assert.equal(updated[1]?.subscriptionOrFilterId, 'keep-me')
	})

	test('eth_getFilterChanges treats a null address as unrestricted', async () => {
		installBrowserMock()
		const { createNewFilter, getEthFilterChanges, getEthereumSubscriptionsAndFilters } = await loadModules()
		const ethereum = createEthereum()
		const socket = { tabId: 1, connectionName: 1n } as const
		const filterId = await createNewFilter({ method: 'eth_newFilter', params: [{ address: null }] }, socket, ethereum, undefined, PASSTHROUGH_STATE, saveChange)
		const simulationState = await createExecutionSimulationState(ethereum, undefined, createSimulationInput(21_000n, 0n, 1n))
		if (simulationState.success === false) throw new Error('simulation unexpectedly failed')

		const { saveSubscriptionChangeWithReply } = await import('../../app/ts/background/subscriptionReplies.js')
		const saveWithReply = saveSubscriptionChangeWithReply((result: EthGetLogsResponse) => ({ type: 'result' as const, method: 'eth_getFilterChanges' as const, result, uniqueRequestIdentifier: { requestSocket: socket, requestId: 17 } }))
		const firstChanges = (await getEthFilterChanges(socket, filterId, ethereum, undefined, toResolvedExecutionSimulationState(simulationState), saveWithReply))?.reply.result
		const { getPendingTerminalReplies } = await import('../../app/ts/background/pendingTerminalReplies.js')
		const undelivered = (await getPendingTerminalReplies()).find((reply) => reply.uniqueRequestIdentifier.requestId === 17)
		assert.deepEqual(undelivered?.result, firstChanges)
		const secondChanges = await getEthFilterChanges(socket, filterId, ethereum, undefined, toResolvedExecutionSimulationState(simulationState), saveChange)
		const storedFilters = await getEthereumSubscriptionsAndFilters()
		const storedFilter = storedFilters.find((filter) => filter.type === 'eth_newFilter' && filter.subscriptionOrFilterId === filterId)
		if (storedFilter === undefined || storedFilter.type !== 'eth_newFilter') throw new Error('stored filter missing')

		assert.equal(firstChanges?.length, 1)
		assert.equal(firstChanges?.[0]?.blockNumber, blockNumber + 1n)
		assert.deepEqual(secondChanges, [])
		assert.equal(storedFilter.calledInlastBlock, blockNumber + 1n)
	})

	test('eth_getFilterChanges with an empty stack does not skip a block that arrives after its state was built', async () => {
		installBrowserMock()
		const { createNewFilter, getEthFilterChanges } = await loadModules()
		const ethereum = createEthereum()
		const socket = { tabId: 1, connectionName: 1n } as const
		const filterId = await createNewFilter({ method: 'eth_newFilter', params: [{}] }, socket, ethereum, undefined, PASSTHROUGH_STATE, saveChange)
		const emptyState = await createExecutionSimulationState(ethereum, undefined, [])
		const newBlockNumber = emptyState.blockNumber + 1n
		const getBlockNumber = spyOn(ethereum, 'getBlockNumber').mockImplementation(async () => newBlockNumber)
		const getLogs = spyOn(ethereum, 'getLogs').mockImplementation(async () => [])
		try {
			await getEthFilterChanges(socket, filterId, ethereum, undefined, toResolvedExecutionSimulationState(emptyState), saveChange)
			assert.equal(getLogs.mock.calls.length, 0)
			await getEthFilterChanges(socket, filterId, ethereum, undefined, toResolvedExecutionSimulationState({ ...emptyState, blockNumber: newBlockNumber }), saveChange)
			const [firstLogRead] = getLogs.mock.calls
			assert.deepEqual([firstLogRead?.[0].fromBlock, firstLogRead?.[0].toBlock], [newBlockNumber, newBlockNumber])
		} finally {
			getLogs.mockRestore()
			getBlockNumber.mockRestore()
		}
	})

	test('concurrent eth_getFilterChanges calls do not return the same logs twice', async () => {
		installBrowserMock()
		const { createNewFilter, getEthFilterChanges } = await loadModules()
		const ethereum = createEthereum()
		const socket = { tabId: 1, connectionName: 1n } as const
		const filterId = await createNewFilter({ method: 'eth_newFilter', params: [{}] }, socket, ethereum, undefined, PASSTHROUGH_STATE, saveChange)
		const simulationState = await createExecutionSimulationState(ethereum, undefined, createSimulationInput(21_000n, 0n, 1n))
		if (simulationState.success === false) throw new Error('simulation unexpectedly failed')
		const resolvedSimulationState = toResolvedExecutionSimulationState(simulationState)

		const concurrentChanges = await Promise.all([
			getEthFilterChanges(socket, filterId, ethereum, undefined, resolvedSimulationState, saveChange),
			getEthFilterChanges(socket, filterId, ethereum, undefined, resolvedSimulationState, saveChange),
		])

		assert.deepEqual(concurrentChanges.map((changes) => changes?.length).sort(), [0, 1])
	})

	test('filter reads are restricted to the socket that created the filter', async () => {
		installBrowserMock()
		const { createNewFilter, getEthFilterChanges, getEthFilterLogs } = await loadModules()
		const ethereum = createEthereum()
		const creatorSocket = { tabId: 1, connectionName: 1n } as const
		const otherSocketInSameTab = { tabId: 1, connectionName: 2n } as const
		const filterId = await createNewFilter({ method: 'eth_newFilter', params: [{}] }, creatorSocket, ethereum, undefined, PASSTHROUGH_STATE, saveChange)

		assert.equal(await getEthFilterChanges(otherSocketInSameTab, filterId, ethereum, undefined, PASSTHROUGH_STATE, saveChange), undefined)
		assert.equal(await getEthFilterLogs(otherSocketInSameTab, filterId, ethereum, undefined, PASSTHROUGH_STATE), undefined)
		assert.deepEqual(await getEthFilterChanges(creatorSocket, filterId, ethereum, undefined, PASSTHROUGH_STATE, saveChange), [])
	})

	test('filter cursors do not rewind when the simulated head moves backwards', async () => {
		installBrowserMock()
		const { getEthFilterChanges, getEthereumSubscriptionsAndFilters, updateEthereumSubscriptionsAndFilters } = await loadModules()
		const ethereum = createEthereum()
		const socket = { tabId: 1, connectionName: 1n } as const
		const futureCursor = blockNumber + 5n
		await updateEthereumSubscriptionsAndFilters(() => ([{
			type: 'eth_newFilter',
			subscriptionOrFilterId: 'future-filter',
			params: { method: 'eth_newFilter', params: [{}] },
			subscriptionCreatorSocket: socket,
			calledInlastBlock: futureCursor,
		}]))

		assert.deepEqual(await getEthFilterChanges(socket, 'future-filter', ethereum, undefined, PASSTHROUGH_STATE, saveChange), [])
		const [storedFilter] = await getEthereumSubscriptionsAndFilters()
		if (storedFilter?.type !== 'eth_newFilter') throw new Error('stored filter missing')
		assert.equal(storedFilter.calledInlastBlock, futureCursor)
	})

	test('newHeads emits each simulated execution block after a gas split', async () => {
		installBrowserMock()
		const { createEthereumSubscription, sendSubscriptionMessagesForNewBlock } = await loadModules()
		const ethereum = createEthereum()
		const socket = { tabId: 1, connectionName: 1n } as const
		const postedMessages: InterceptorMessageToInpage[] = []
		const websiteTabConnections = createConnectionsForSocket(socket, createCollectingWebsitePort(postedMessages))
		const subscriptionId = await createEthereumSubscription({ method: 'eth_subscribe', params: ['newHeads'] }, socket, saveChange)
		const splitSimulationInput = [{
			stateOverrides: {},
			transactions: [
				{
					signedTransaction: mockSignTransaction({
						...exampleTransaction,
						nonce: 0n,
						gas: 20_000_000n,
					}),
					website: { websiteOrigin: 'test', icon: undefined, title: undefined },
					created: new Date(),
					originalRequestParameters: { method: 'eth_sendTransaction', params: [{}]},
					transactionIdentifier: 2n,
				},
				{
					signedTransaction: mockSignTransaction({
						...exampleTransaction,
						nonce: 1n,
						gas: 20_000_000n,
					}),
					website: { websiteOrigin: 'test', icon: undefined, title: undefined },
					created: new Date(),
					originalRequestParameters: { method: 'eth_sendTransaction', params: [{}]},
					transactionIdentifier: 3n,
				},
			],
			signedMessages: [],
			blockTimeManipulation: { type: 'AddToTimestamp', deltaToAdd: 12n, deltaUnit: 'Seconds' },
			simulateWithZeroBaseFee: false,
		}] as const
		const simulationState = await createExecutionSimulationState(ethereum, undefined, splitSimulationInput)
		if (simulationState.success === false) throw new Error('simulation unexpectedly failed')

		await sendSubscriptionMessagesForNewBlock(blockNumber, ethereum, true, websiteTabConnections, async () => toResolvedExecutionSimulationState(simulationState))

		const emittedBlockNumbers = postedMessages.flatMap((message) => {
			if (message.type !== 'result' || !('method' in message) || message.method !== 'newHeads') return []
			if (!('result' in message) || !('result' in message.result)) throw new Error('wrong subscription payload')
			if (message.result.result === null) throw new Error('missing simulated block payload')
			assert.equal(message.subscription, subscriptionId)
			assert.equal(message.result.subscription, subscriptionId)
			return [message.result.result.number]
		})
		assert.equal(emittedBlockNumbers.length, 3)
		assert.deepEqual(emittedBlockNumbers, [blockNumber, blockNumber + 1n, blockNumber + 2n])
	})

	test('newHeads prunes many stale subscriptions in one write while another socket in the same tab remains live', async () => {
		installBrowserMock()
		const { createEthereumSubscription, getEthereumSubscriptionsAndFilters, sendSubscriptionMessagesForNewBlock, updateEthereumSubscriptionsAndFilters } = await loadModules()
		const ethereum = createEthereum()
		const staleSocket = { tabId: 2, connectionName: 1n } as const
		const liveSocket = { tabId: 2, connectionName: 2n } as const
		const postedMessages: InterceptorMessageToInpage[] = []
		const websiteTabConnections = createConnectionsForSocket(liveSocket, createCollectingWebsitePort(postedMessages))

		await updateEthereumSubscriptionsAndFilters(() => [])
		const staleSubscriptionId = await createEthereumSubscription({ method: 'eth_subscribe', params: ['newHeads'] }, staleSocket, saveChange)
		const liveSubscriptionId = await createEthereumSubscription({ method: 'eth_subscribe', params: ['newHeads'] }, liveSocket, saveChange)
		await updateEthereumSubscriptionsAndFilters((subscriptions) => subscriptions.concat(Array.from({ length: 128 }, (_, index) => ({
			type: 'newHeads',
			subscriptionOrFilterId: `stale-${index}`,
			params: { method: 'eth_subscribe', params: ['newHeads'] },
			subscriptionCreatorSocket: staleSocket,
		}))))

		const writes = spyOn(browser.storage.local, 'set')
		try {
			await sendSubscriptionMessagesForNewBlock(blockNumber, ethereum, false, websiteTabConnections, async () => PASSTHROUGH_STATE)
			assert.equal(writes.mock.calls.length, 1)
		} finally {
			writes.mockRestore()
		}

		const emittedBlockNumbers = postedMessages.flatMap((message) => {
			if (message.type !== 'result' || !('method' in message) || message.method !== 'newHeads') return []
			if (!('result' in message) || !('result' in message.result)) throw new Error('wrong subscription payload')
			if (message.result.result === null) throw new Error('missing block payload')
			return [message.result.result.number]
		})

		assert.deepEqual(emittedBlockNumbers, [blockNumber])
		assert.deepEqual((await getEthereumSubscriptionsAndFilters()).map((subscription) => subscription.subscriptionOrFilterId), [liveSubscriptionId])
		assert.notEqual(staleSubscriptionId, liveSubscriptionId)
	})

	test('bulk pruning preserves a concurrent subscription without notifying it before its reply', async () => {
		installBrowserMock()
		const { createEthereumSubscription, getEthereumSubscriptionsAndFilters, sendSubscriptionMessagesForNewBlock, updateEthereumSubscriptionsAndFilters } = await loadModules()
		await updateEthereumSubscriptionsAndFilters(() => [])
		await createEthereumSubscription({ method: 'eth_subscribe', params: ['newHeads'] }, { tabId: 3, connectionName: 1n }, saveChange)
		const liveSocket = { tabId: 2, connectionName: 2n }
		const postedMessages: InterceptorMessageToInpage[] = []
		const connections = createConnectionsForSocket(liveSocket, createCollectingWebsitePort(postedMessages))
		const read = browser.storage.local.get.bind(browser.storage.local)
		let appendDuringRead = true
		let appended: string | undefined
		const reads = spyOn(browser.storage.local, 'get').mockImplementation(async (keys) => {
			const snapshot = await read(keys)
			if (appendDuringRead && (keys === 'ethereumSubscriptionsAndFilters' || (Array.isArray(keys) && keys.includes('ethereumSubscriptionsAndFilters')))) {
				appendDuringRead = false
				appended = await createEthereumSubscription({ method: 'eth_subscribe', params: ['newHeads'] }, liveSocket, saveChange)
			}
			return snapshot
		})
		try {
			await sendSubscriptionMessagesForNewBlock(blockNumber, createEthereum(), false, connections, async () => PASSTHROUGH_STATE)
		} finally {
			reads.mockRestore()
		}
		if (appended === undefined) throw new Error('Expected a subscription during the block snapshot read')
		assert.deepEqual((await getEthereumSubscriptionsAndFilters()).map(({ subscriptionOrFilterId }) => subscriptionOrFilterId), [appended])
		assert.deepEqual(postedMessages, [])
	})

	test('stale syncing subscriptions are pruned in the same single write while a live syncing subscription stays silent on new blocks', async () => {
		installBrowserMock()
		const { createEthereumSubscription, getEthereumSubscriptionsAndFilters, sendSubscriptionMessagesForNewBlock, updateEthereumSubscriptionsAndFilters } = await loadModules()
		const ethereum = createEthereum()
		const staleSocket = { tabId: 2, connectionName: 1n } as const
		const liveSocket = { tabId: 2, connectionName: 2n } as const
		const postedMessages: InterceptorMessageToInpage[] = []
		const websiteTabConnections = createConnectionsForSocket(liveSocket, createCollectingWebsitePort(postedMessages))

		await updateEthereumSubscriptionsAndFilters(() => [])
		await createEthereumSubscription({ method: 'eth_subscribe', params: ['syncing'] }, staleSocket, saveChange)
		const liveSubscriptionId = await createEthereumSubscription({ method: 'eth_subscribe', params: ['syncing'] }, liveSocket, saveChange)
		await updateEthereumSubscriptionsAndFilters((subscriptions) => subscriptions.concat(Array.from({ length: 128 }, (_, index) => ({
			type: 'syncing',
			subscriptionOrFilterId: `stale-syncing-${index}`,
			params: { method: 'eth_subscribe', params: ['syncing'] },
			subscriptionCreatorSocket: staleSocket,
		}))))

		const writes = spyOn(browser.storage.local, 'set')
		try {
			await sendSubscriptionMessagesForNewBlock(blockNumber, ethereum, false, websiteTabConnections, async () => PASSTHROUGH_STATE)
			assert.equal(writes.mock.calls.length, 1)
		} finally {
			writes.mockRestore()
		}

		assert.deepEqual(postedMessages, [])
		assert.deepEqual((await getEthereumSubscriptionsAndFilters()).map((subscription) => [subscription.type, subscription.subscriptionOrFilterId]), [['syncing', liveSubscriptionId]])
	})

	test('newHeads reuses one simulated state computation across multiple live subscribers', async () => {
		installBrowserMock()
		const { createEthereumSubscription, sendSubscriptionMessagesForNewBlock } = await loadModules()
		const ethereum = createEthereum()
		const sockets = [
			{ tabId: 1, connectionName: 1n } as const,
			{ tabId: 2, connectionName: 2n } as const,
		]
		const postedMessages: InterceptorMessageToInpage[] = []
		const websiteTabConnections = new Map(sockets.flatMap((socket) => [...createConnectionsForSocket(socket, createCollectingWebsitePort(postedMessages))]))
		for (const socket of sockets) {
			await createEthereumSubscription({ method: 'eth_subscribe', params: ['newHeads'] }, socket, saveChange)
		}
		const simulationState = await createExecutionSimulationState(ethereum, undefined, createSimulationInput(21_000n, 0n, 1n))
		if (simulationState.success === false) throw new Error('simulation unexpectedly failed')
		let simulationStateRequests = 0

		await sendSubscriptionMessagesForNewBlock(blockNumber, ethereum, true, websiteTabConnections, async () => {
			simulationStateRequests++
			return toResolvedExecutionSimulationState(simulationState)
		})

		assert.equal(simulationStateRequests, 1)
		const emittedMessages = postedMessages.filter((message) => message.type === 'result' && 'method' in message && message.method === 'newHeads')
		assert.equal(emittedMessages.length, 4)
	})
})

test('an unexpected subscriber failure behind an expected one is reported once', async () => {
	installBrowserMock()
	const { createEthereumSubscription, sendSubscriptionMessagesForNewBlock, getInterceptorErrorDiagnostics } = await loadModules()
	const expectedFailure = new Error(NEW_BLOCK_ABORT)
	const sharedUnexpectedFailure = new Error('subscriber failed')
	const websiteTabConnections = new Map([expectedFailure, sharedUnexpectedFailure, sharedUnexpectedFailure].flatMap((failure, index) => {
		const socket = { tabId: index + 1, connectionName: 1n }
		return [...createConnectionsForSocket(socket, createMockPort({ onPostMessage: () => { throw failure } }).port)]
	}))
	for (const tabId of websiteTabConnections.keys()) await createEthereumSubscription({ method: 'eth_subscribe', params: ['newHeads'] }, { tabId, connectionName: 1n }, saveChange)
	await withSilencedConsole(async () => await assert.rejects(
		sendSubscriptionMessagesForNewBlock(blockNumber, createEthereum(), false, websiteTabConnections, async () => PASSTHROUGH_STATE),
		(error: unknown) => error === expectedFailure,
	))
	assert.deepEqual((await getInterceptorErrorDiagnostics()).map(({ message }) => message), ['subscriber failed'])
})

test('subscription pruning waits for a reconnect and resets the deadline when the socket returns', async () => {
	const { createSubscriptionReconnectGrace } = await import('../../app/ts/simulation/services/EthereumSubscriptionService.js')
	let now = 0
	const expired = createSubscriptionReconnectGrace(() => now)
	const socket = { tabId: 1, connectionName: 1n }
	assert.equal(expired(socket, false), false)
	now = 29_999
	assert.equal(expired(socket, false), false)
	assert.equal(expired(socket, true), false)
	now = 30_001
	assert.equal(expired(socket, false), false)
	now += 30_000
	assert.equal(expired(socket, false), true)
})
