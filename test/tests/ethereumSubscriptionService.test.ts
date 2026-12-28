import * as assert from 'node:assert'
import { describe, spyOn, test } from 'bun:test'
import { createExecutionSimulationState, mockSignTransaction } from '../../app/ts/simulation/services/SimulationModeEthereumClientService.js'
import { DEFAULT_BLOCK_MANIPULATION } from '../../app/ts/config/defaults.js'
import { InterceptorMessageToInpage } from '../../app/ts/types/interceptor-messages.js'
import { EthereumSubscriptionsAndFilters, PASSTHROUGH_STATE, toResolvedExecutionSimulationState } from '../../app/ts/types/visualizer-types.js'
import { METAMASK_ERROR_METHOD_NOT_SUPPORTED_BY_PROVIDER } from '../../app/ts/utils/constants.js'
import { JsonRpcResponseError } from '../../app/ts/utils/errors.js'
import { createMockPort } from '../harness/browserMock.js'
import { createPerTestBrowserMockInstaller } from '../harness/perTest.js'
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

let lastRequestId = 100
const nextRequestFrom = (requestSocket: { readonly tabId: number, readonly connectionName: bigint }) => ({ requestSocket, requestId: ++lastRequestId })

async function loadModules() {
	return {
		...await import('../../app/ts/simulation/services/EthereumSubscriptionService.js'),
		...await import('../../app/ts/background/storageVariables.js'),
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
				createEthereumSubscription({ method: 'eth_subscribe', params: [subscriptionType] }, socket, nextRequestFrom(socket)),
				(error: unknown) => error instanceof JsonRpcResponseError
					&& error.code === METAMASK_ERROR_METHOD_NOT_SUPPORTED_BY_PROVIDER
					&& error.message.includes(subscriptionType),
			)
		}
		assert.deepEqual(await getEthereumSubscriptionsAndFilters(), [])
	})

	test('syncing subscriptions send one false notification as their initial message, nothing on new blocks and can be unsubscribed', async () => {
		installBrowserMock()
		const { createEthereumSubscription, getEthereumSubscriptionsAndFilters, removeEthereumSubscription, sendSubscriptionMessagesForNewBlock, updateEthereumSubscriptionsAndFilters } = await loadModules()
		const ethereum = createEthereum()
		const socket = { tabId: 3, connectionName: 1n } as const
		const postedMessages: InterceptorMessageToInpage[] = []
		const websiteTabConnections = createConnectionsForSocket(socket, createCollectingWebsitePort(postedMessages))

		await updateEthereumSubscriptionsAndFilters(() => [])
		const { reply: { result: subscriptionId }, sendInitialMessages } = await createEthereumSubscription({ method: 'eth_subscribe', params: ['syncing'] }, socket, nextRequestFrom(socket))
		assert.deepEqual((await getEthereumSubscriptionsAndFilters()).map((subscription) => [subscription.type, subscription.subscriptionOrFilterId]), [['syncing', subscriptionId]])
		// Creating the subscription sends nothing; the caller sends the initial messages once its reply was delivered.
		assert.deepEqual(postedMessages, [])

		sendInitialMessages(websiteTabConnections)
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

		assert.equal((await removeEthereumSubscription(socket, 'eth_unsubscribe', subscriptionId, nextRequestFrom(socket))).reply.result, true)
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
		const { createEthereumSubscription, updateEthereumSubscriptionsAndFilters } = await loadModules()
		const socket = { tabId: 4, connectionName: 1n } as const
		const postedMessages: InterceptorMessageToInpage[] = []
		const websiteTabConnections = createConnectionsForSocket(socket, createCollectingWebsitePort(postedMessages))

		await updateEthereumSubscriptionsAndFilters(() => [])
		const { sendInitialMessages } = await createEthereumSubscription({ method: 'eth_subscribe', params: ['newHeads'] }, socket, nextRequestFrom(socket))
		sendInitialMessages(websiteTabConnections)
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

		assert.equal((await removeEthereumSubscription(socket, 'eth_unsubscribe', 'remove-me', nextRequestFrom(socket))).reply.result, true)
		assert.deepEqual((await getEthereumSubscriptionsAndFilters()).map((entry) => entry.subscriptionOrFilterId), ['keep-same-socket', 'keep-other-socket'])
		const { getPendingTerminalReplies } = await import('../../app/ts/background/pendingTerminalReplies.js')
		assert.deepEqual((await getPendingTerminalReplies()).map(({ method, result }) => ({ method, result })), [{ method: 'eth_unsubscribe', result: true }])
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

		const firstChanges = (await getEthFilterChanges(filterSocket, 'filter-1', ethereum, undefined, toResolvedExecutionSimulationState(simulationState), nextRequestFrom(filterSocket)))?.reply.result
		assert.equal(firstChanges?.length, 1)
		assert.equal(firstChanges?.[0]?.address, matchingLog.address)

		const secondChanges = (await getEthFilterChanges(filterSocket, 'filter-1', ethereum, undefined, toResolvedExecutionSimulationState(simulationState), nextRequestFrom(filterSocket)))?.reply.result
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
		const { reply: { result: filterId } } = await createNewFilter({ method: 'eth_newFilter', params: [{ address: null }] }, socket, ethereum, undefined, PASSTHROUGH_STATE, nextRequestFrom(socket))
		const simulationState = await createExecutionSimulationState(ethereum, undefined, createSimulationInput(21_000n, 0n, 1n))
		if (simulationState.success === false) throw new Error('simulation unexpectedly failed')

		const firstChanges = (await getEthFilterChanges(socket, filterId, ethereum, undefined, toResolvedExecutionSimulationState(simulationState), { requestSocket: socket, requestId: 17 }))?.reply.result
		const { getPendingTerminalReplies } = await import('../../app/ts/background/pendingTerminalReplies.js')
		const undelivered = (await getPendingTerminalReplies()).find((reply) => reply.uniqueRequestIdentifier.requestId === 17)
		assert.deepEqual(undelivered?.result, firstChanges)
		const secondChanges = (await getEthFilterChanges(socket, filterId, ethereum, undefined, toResolvedExecutionSimulationState(simulationState), nextRequestFrom(socket)))?.reply.result
		const storedFilters = await getEthereumSubscriptionsAndFilters()
		const storedFilter = storedFilters.find((filter) => filter.type === 'eth_newFilter' && filter.subscriptionOrFilterId === filterId)
		if (storedFilter === undefined || storedFilter.type !== 'eth_newFilter') throw new Error('stored filter missing')

		assert.equal(firstChanges?.length, 1)
		assert.equal(firstChanges?.[0]?.blockNumber, blockNumber + 1n)
		assert.deepEqual(secondChanges, [])
		assert.equal(storedFilter.calledInlastBlock, blockNumber + 1n)
	})

	test('concurrent eth_getFilterChanges calls do not return the same logs twice', async () => {
		installBrowserMock()
		const { createNewFilter, getEthFilterChanges } = await loadModules()
		const ethereum = createEthereum()
		const socket = { tabId: 1, connectionName: 1n } as const
		const { reply: { result: filterId } } = await createNewFilter({ method: 'eth_newFilter', params: [{}] }, socket, ethereum, undefined, PASSTHROUGH_STATE, nextRequestFrom(socket))
		const simulationState = await createExecutionSimulationState(ethereum, undefined, createSimulationInput(21_000n, 0n, 1n))
		if (simulationState.success === false) throw new Error('simulation unexpectedly failed')
		const resolvedSimulationState = toResolvedExecutionSimulationState(simulationState)

		const concurrentChanges = await Promise.all([
			getEthFilterChanges(socket, filterId, ethereum, undefined, resolvedSimulationState, nextRequestFrom(socket)),
			getEthFilterChanges(socket, filterId, ethereum, undefined, resolvedSimulationState, nextRequestFrom(socket)),
		])

		assert.deepEqual(concurrentChanges.map((changes) => changes?.reply.result.length).sort(), [0, 1])
	})

	test('filter reads are restricted to the socket that created the filter', async () => {
		installBrowserMock()
		const { createNewFilter, getEthFilterChanges, getEthFilterLogs } = await loadModules()
		const ethereum = createEthereum()
		const creatorSocket = { tabId: 1, connectionName: 1n } as const
		const otherSocketInSameTab = { tabId: 1, connectionName: 2n } as const
		const { reply: { result: filterId } } = await createNewFilter({ method: 'eth_newFilter', params: [{}] }, creatorSocket, ethereum, undefined, PASSTHROUGH_STATE, nextRequestFrom(creatorSocket))

		assert.equal((await getEthFilterChanges(otherSocketInSameTab, filterId, ethereum, undefined, PASSTHROUGH_STATE, nextRequestFrom(otherSocketInSameTab)))?.reply.result, undefined)
		assert.equal(await getEthFilterLogs(otherSocketInSameTab, filterId, ethereum, undefined, PASSTHROUGH_STATE), undefined)
		assert.deepEqual((await getEthFilterChanges(creatorSocket, filterId, ethereum, undefined, PASSTHROUGH_STATE, nextRequestFrom(creatorSocket)))?.reply.result, [])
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

		assert.deepEqual((await getEthFilterChanges(socket, 'future-filter', ethereum, undefined, PASSTHROUGH_STATE, nextRequestFrom(socket)))?.reply.result, [])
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
		const { reply: { result: subscriptionId } } = await createEthereumSubscription({ method: 'eth_subscribe', params: ['newHeads'] }, socket, nextRequestFrom(socket))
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
		const { reply: { result: staleSubscriptionId } } = await createEthereumSubscription({ method: 'eth_subscribe', params: ['newHeads'] }, staleSocket, nextRequestFrom(staleSocket))
		const { reply: { result: liveSubscriptionId } } = await createEthereumSubscription({ method: 'eth_subscribe', params: ['newHeads'] }, liveSocket, nextRequestFrom(liveSocket))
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
		await createEthereumSubscription({ method: 'eth_subscribe', params: ['newHeads'] }, { tabId: 3, connectionName: 1n }, nextRequestFrom({ tabId: 3, connectionName: 1n }))
		const liveSocket = { tabId: 2, connectionName: 2n }
		const postedMessages: InterceptorMessageToInpage[] = []
		const connections = createConnectionsForSocket(liveSocket, createCollectingWebsitePort(postedMessages))
		const read = browser.storage.local.get.bind(browser.storage.local)
		let appendDuringRead = true
		let appended: Awaited<ReturnType<typeof createEthereumSubscription>> | undefined
		const reads = spyOn(browser.storage.local, 'get').mockImplementation(async (keys) => {
			const snapshot = await read(keys)
			if (appendDuringRead && (keys === 'ethereumSubscriptionsAndFilters' || (Array.isArray(keys) && keys.includes('ethereumSubscriptionsAndFilters')))) {
				appendDuringRead = false
				appended = await createEthereumSubscription({ method: 'eth_subscribe', params: ['newHeads'] }, liveSocket, nextRequestFrom(liveSocket))
			}
			return snapshot
		})
		try {
			await sendSubscriptionMessagesForNewBlock(blockNumber, createEthereum(), false, connections, async () => PASSTHROUGH_STATE)
		} finally {
			reads.mockRestore()
		}
		if (appended === undefined) throw new Error('Expected a subscription during the block snapshot read')
		assert.deepEqual((await getEthereumSubscriptionsAndFilters()).map(({ subscriptionOrFilterId }) => subscriptionOrFilterId), [appended.reply.result])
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
		await createEthereumSubscription({ method: 'eth_subscribe', params: ['syncing'] }, staleSocket, nextRequestFrom(staleSocket))
		const { reply: { result: liveSubscriptionId } } = await createEthereumSubscription({ method: 'eth_subscribe', params: ['syncing'] }, liveSocket, nextRequestFrom(liveSocket))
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
			await createEthereumSubscription({ method: 'eth_subscribe', params: ['newHeads'] }, socket, nextRequestFrom(socket))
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
