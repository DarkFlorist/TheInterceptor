import type { EthNewFilter, EthSubscribeParams } from '../../types/JsonRpc-types.js'
import { hasOwnKey } from '../../utils/typescript.js'
import type { EthereumClientService } from './EthereumClientService.js'
import { commitWithTerminalReply } from '../../background/pendingTerminalReplies.js'
import type { InterceptedRequestForward } from '../../types/interceptor-messages.js'
import { changeEthereumSubscriptionsAndFiltersExclusively, getEthereumSubscriptionsAndFilters, updateEthereumSubscriptionsAndFilters } from '../../background/storageVariables.js'
import type { EthereumSubscriptionsAndFilters, ResolvedExecutionSimulationState, ResolvedSimulationInput } from '../../types/visualizer-types.js'
import type { WebsiteTabConnections } from '../../types/user-interface-types.js'
import { getSimulatedBlockFromInput, getSimulatedBlockNumber, getSimulatedBlockNumberFromInput, getSimulatedLogs } from './SimulationModeEthereumClientService.js'
import { sendSubscriptionReplyOrCallBack } from '../../background/messageSending.js'
import type { UniqueRequestIdentifier, WebsiteSocket } from '../../utils/requests.js'
import { websiteSocketToString } from '../../background/backgroundUtils.js'
import { createScopedKeyedSerialExecutor } from '../../utils/semaphore.js'
import { JsonRpcResponseError } from '../../utils/errors.js'
import { METAMASK_ERROR_METHOD_NOT_SUPPORTED_BY_PROVIDER } from '../../utils/constants.js'
import type { EthereumBlockHeaderWithTransactionHashes } from '../../types/wire-types.js'

const dec2hex = (dec: number) => dec.toString(16).padStart(2, '0')

function generateId(len: number) {
	const arr = new Uint8Array((len || 40) / 2)
	globalThis.crypto.getRandomValues(arr)
	return `0x${ Array.from(arr, dec2hex).join('') }`
}

// If a worker stops after consuming a log range or allocating an id, the website's original request must still be answerable on reconnect, so the reply is saved with the change it reports. The result tells callers to deliver the saved reply instead of sending their own.
async function changeSubscriptionsWithReply<Reply extends InterceptedRequestForward>(change: (previous: EthereumSubscriptionsAndFilters) => { readonly subscriptions: EthereumSubscriptionsAndFilters, readonly reply: Reply }) {
	return await changeEthereumSubscriptionsAndFiltersExclusively(async (previous) => {
		const { subscriptions, reply } = change(previous)
		await commitWithTerminalReply(reply.uniqueRequestIdentifier, async (commit) => await commit(reply, { ethereumSubscriptionsAndFilters: subscriptions }))
		return { kind: 'committed' as const, reply }
	})
}

export async function removeEthereumSubscription(socket: WebsiteSocket, method: 'eth_unsubscribe' | 'eth_uninstallFilter', subscriptionOrFilterId: string, uniqueRequestIdentifier: UniqueRequestIdentifier) {
	return await changeSubscriptionsWithReply((previous) => {
		// Only the tab and connection that created the subscription can remove it.
		const subscriptions = previous.filter((subscription) => subscription.subscriptionOrFilterId !== subscriptionOrFilterId || !isSameWebsiteSocket(subscription.subscriptionCreatorSocket, socket))
		return { subscriptions, reply: { uniqueRequestIdentifier, type: 'result' as const, method, result: subscriptions.length !== previous.length } }
	})
}

const isSameWebsiteSocket = (left: WebsiteSocket, right: WebsiteSocket) => left.tabId === right.tabId && left.connectionName === right.connectionName
const filterChangesScope = {}
const runFilterChangeSerially = createScopedKeyedSerialExecutor<typeof filterChangesScope, string>()

type StoredEthSubscription = Exclude<EthereumSubscriptionsAndFilters[number], { readonly type: 'eth_newFilter' }>
// newHeads reads getBlock with fullObjects=false; ReturnType would use its last, boolean overload.
type LiveBlock = EthereumBlockHeaderWithTransactionHashes
type SimulatedBlock = NonNullable<Awaited<ReturnType<typeof getSimulatedBlockFromInput>>>
// Each is fetched at most once per block, however many subscribers need it.
type NewBlockSources = {
	readonly isSimulation: boolean
	readonly getLiveBlock: () => Promise<LiveBlock>
	readonly getSimulatedBlocks: () => Promise<readonly SimulatedBlock[]>
}
type EthSubscriptionTypeBehaviour = {
	// Sent once, right after the subscriber received the eth_subscribe reply carrying the subscription id.
	readonly sendInitialMessages: (websiteTabConnections: WebsiteTabConnections, subscription: StoredEthSubscription) => void
	readonly sendNewBlockMessages: (websiteTabConnections: WebsiteTabConnections, subscription: StoredEthSubscription, newBlockSources: NewBlockSources) => Promise<void>
}

// Everything that differs between the supported eth_subscribe types; createEthereumSubscription rejects types without an entry. Supporting a type takes an entry here, its stored record runtype in EthereumSubscriptionsAndFilters and its notification payload in SubscriptionReturnValue; the Record type makes a stored type without an entry a type error.
const ethSubscriptionTypes: Record<StoredEthSubscription['type'], EthSubscriptionTypeBehaviour> = {
	newHeads: {
		// newHeads subscribers are only notified about blocks that arrive after they subscribed.
		sendInitialMessages: () => undefined,
		sendNewBlockMessages: async (websiteTabConnections, subscription, newBlockSources) => {
			const newBlock = await newBlockSources.getLiveBlock()
			sendSubscriptionReplyOrCallBack(websiteTabConnections, subscription.subscriptionCreatorSocket, {
				type: 'result',
				method: 'newHeads' as const,
				result: { subscription: subscription.subscriptionOrFilterId, result: newBlock } as const,
				subscription: subscription.subscriptionOrFilterId,
			})
			if (!newBlockSources.isSimulation) return
			for (const simulatedBlock of await newBlockSources.getSimulatedBlocks()) {
				// post our simulated blocks on top (reorg them)
				sendSubscriptionReplyOrCallBack(websiteTabConnections, subscription.subscriptionCreatorSocket, {
					type: 'result',
					method: 'newHeads' as const,
					result: { subscription: subscription.subscriptionOrFilterId, result: simulatedBlock },
					subscription: subscription.subscriptionOrFilterId,
				})
			}
		},
	},
	syncing: {
		// geth immediately sends a new subscriber its current sync status. The Interceptor treats its RPC node as always synced, so that status is `false`, and new blocks cannot change it.
		sendInitialMessages: (websiteTabConnections, subscription) => {
			sendSubscriptionReplyOrCallBack(websiteTabConnections, subscription.subscriptionCreatorSocket, {
				type: 'result',
				method: 'syncing',
				result: { subscription: subscription.subscriptionOrFilterId, result: false },
				subscription: subscription.subscriptionOrFilterId,
			})
		},
		sendNewBlockMessages: async () => undefined,
	},
}

// A worker restart temporarily empties the connection map. Give the same socket a chance to reconnect before pruning subscriptions and filter cursors.
export function createSubscriptionReconnectGrace(now: () => number = Date.now) {
	const missingSince = new Map<string, number>()
	return (socket: WebsiteSocket, connected: boolean) => {
		const key = websiteSocketToString(socket)
		if (connected) {
			missingSince.delete(key)
			return false
		}
		const firstMissing = missingSince.get(key) ?? now()
		missingSince.set(key, firstMissing)
		return now() - firstMissing >= 30_000
	}
}

export async function sendSubscriptionMessagesForNewBlock(
	blockNumber: bigint,
	ethereumClientService: EthereumClientService,
	isSimulation: boolean,
	websiteTabConnections: WebsiteTabConnections,
	getSimulationState: (ethereumClientService: EthereumClientService) => Promise<ResolvedExecutionSimulationState>,
	canPrune?: ReturnType<typeof createSubscriptionReconnectGrace>,
) {
	const storedSubscriptions = await getEthereumSubscriptionsAndFilters()
	const isConnected = (subscription: EthereumSubscriptionsAndFilters[number]) => websiteTabConnections.get(subscription.subscriptionCreatorSocket.tabId)
		?.connections[websiteSocketToString(subscription.subscriptionCreatorSocket)] !== undefined
	// Prune in one repository update instead of serializing and writing the remaining list once per stale entry. Recheck connectivity inside the update so concurrent reconnections are preserved.
	const expired = new Set<string>()
	for (const item of storedSubscriptions) {
		const connected = isConnected(item)
		if (canPrune?.(item.subscriptionCreatorSocket, connected) ?? !connected) expired.add(websiteSocketToString(item.subscriptionCreatorSocket))
	}
	if (expired.size > 0) {
		await updateEthereumSubscriptionsAndFilters((subscriptions) => subscriptions.filter((item) => !expired.has(websiteSocketToString(item.subscriptionCreatorSocket)) || isConnected(item)))
		for (const item of storedSubscriptions) {
			if (expired.has(websiteSocketToString(item.subscriptionCreatorSocket))) canPrune?.(item.subscriptionCreatorSocket, true)
		}
	}
	let liveBlockPromise: Promise<LiveBlock> | undefined
	let simulationStatePromise: Promise<ResolvedExecutionSimulationState> | undefined
	let simulatedBlocksPromise: Promise<readonly SimulatedBlock[]> | undefined
	const getLiveBlock = async () => {
		if (liveBlockPromise === undefined) liveBlockPromise = ethereumClientService.getBlock(undefined, blockNumber, false)
		return await liveBlockPromise
	}
	const getCachedSimulationState = async () => {
		if (simulationStatePromise === undefined) simulationStatePromise = getSimulationState(ethereumClientService)
		return await simulationStatePromise
	}
	const getSimulatedBlocks = async () => {
		if (simulatedBlocksPromise !== undefined) return await simulatedBlocksPromise
		simulatedBlocksPromise = (async () => {
			const simulationState = await getCachedSimulationState()
			if (simulationState.kind === 'passthrough' || simulationState.value.success !== true) return []
			const simulationInput = { kind: 'simulated' as const, value: simulationState.value.simulationStateInput }
			const simulatedHead = await getSimulatedBlockNumberFromInput(ethereumClientService, undefined, simulationInput)
			const simulatedBlocks = []
			for (let simulatedBlockNumber = blockNumber + 1n; simulatedBlockNumber <= simulatedHead; simulatedBlockNumber++) {
				const simulatedBlock = await getSimulatedBlockFromInput(ethereumClientService, undefined, simulationInput, simulatedBlockNumber, false)
				if (simulatedBlock !== null) simulatedBlocks.push(simulatedBlock)
			}
			return simulatedBlocks
		})()
		return await simulatedBlocksPromise
	}
	const newBlockSources = { isSimulation, getLiveBlock, getSimulatedBlocks }
	// Notify only subscribers present when this block started; pruning must not admit a subscription whose reply is still pending.
	const failures: unknown[] = []
	for (const subscriptionOrFilter of storedSubscriptions) {
		// A socket can disconnect while an earlier subscriber's block fetch is in flight; the next block's bulk cleanup will prune it.
		if (!isConnected(subscriptionOrFilter)) continue
		if (subscriptionOrFilter.type === 'eth_newFilter') continue // filters are polled through eth_getFilterChanges instead
		try {
			await ethSubscriptionTypes[subscriptionOrFilter.type].sendNewBlockMessages(websiteTabConnections, subscriptionOrFilter, newBlockSources)
		} catch (error) {
			failures.push(error)
		}
	}
	if (failures.length > 0) throw failures[0]
}

// A fresh reply and a reply recovered from storage use the same initial notification behavior.
export function sendInitialSubscriptionMessages(connections: WebsiteTabConnections, subscription: StoredEthSubscription) {
	ethSubscriptionTypes[subscription.type].sendInitialMessages(connections, subscription)
}

export async function createEthereumSubscription(params: EthSubscribeParams, subscriptionCreatorSocket: WebsiteSocket, uniqueRequestIdentifier: UniqueRequestIdentifier) {
	const type = params.params[0]
	if (!hasOwnKey(ethSubscriptionTypes, type)) {
		throw new JsonRpcResponseError({
			jsonrpc: '2.0',
			id: 1,
			error: {
				code: METAMASK_ERROR_METHOD_NOT_SUPPORTED_BY_PROVIDER,
				message: `Dapp requested for '${ type }' subscription but it's not implemented`,
			},
		})
	}
	// TypeScript checks an object whose discriminant is a union of literals against each member of the discriminated union, so `type` narrowed to 'newHeads' | 'syncing' is accepted here, and `bun run typecheck` verifies it.
	const subscription: StoredEthSubscription = { type, subscriptionOrFilterId: generateId(40), params, subscriptionCreatorSocket }
	const committed = await changeSubscriptionsWithReply((previous) => ({
		subscriptions: previous.concat(subscription),
		reply: { uniqueRequestIdentifier, type: 'result' as const, method: 'eth_subscribe' as const, result: subscription.subscriptionOrFilterId },
	}))
	return {
		...committed,
		sendInitialMessages: (websiteTabConnections: WebsiteTabConnections) => sendInitialSubscriptionMessages(websiteTabConnections, subscription),
	}
}

export async function createNewFilter(params: EthNewFilter, subscriptionCreatorSocket: WebsiteSocket, ethereumClientService: EthereumClientService, requestAbortController: AbortController | undefined, simulationInput: ResolvedSimulationInput, uniqueRequestIdentifier: UniqueRequestIdentifier) {
	const calledInlastBlock = await getSimulatedBlockNumberFromInput(ethereumClientService, requestAbortController, simulationInput)
	const subscriptionOrFilterId = generateId(40)
	return await changeSubscriptionsWithReply((previous) => ({
		subscriptions: previous.concat({ type: 'eth_newFilter', subscriptionOrFilterId, params, subscriptionCreatorSocket, calledInlastBlock }),
		reply: { uniqueRequestIdentifier, type: 'result' as const, method: params.method, result: subscriptionOrFilterId },
	}))
}

export async function getEthFilterChanges(socket: WebsiteSocket, filterId: string, ethereumClientService: EthereumClientService, requestAbortController: AbortController | undefined, simulationState: ResolvedExecutionSimulationState, uniqueRequestIdentifier: UniqueRequestIdentifier) {
	return await runFilterChangeSerially(filterChangesScope, `${ websiteSocketToString(socket) }:${ filterId }`, async () => {
		const filtersAndSubscriptions = await getEthereumSubscriptionsAndFilters()
		const filter = filtersAndSubscriptions.find((subscriptionOrfilter) => subscriptionOrfilter.subscriptionOrFilterId === filterId && isSameWebsiteSocket(subscriptionOrfilter.subscriptionCreatorSocket, socket))
		if (filter === undefined || filter.type !== 'eth_newFilter') return undefined
		if (filter.params.params[0].blockHash !== undefined) throw new Error('blockHash not supported for this method')
		const calledInlastBlock = await getSimulatedBlockNumber(ethereumClientService, requestAbortController, simulationState)
		const logs = calledInlastBlock > filter.calledInlastBlock
			? await getSimulatedLogs(ethereumClientService, requestAbortController, simulationState, { ...filter.params.params[0], fromBlock: filter.calledInlastBlock + 1n, toBlock: calledInlastBlock })
			: []
		return await changeSubscriptionsWithReply((previous) => ({
			subscriptions: previous.map((subscriptionOrfilter) => subscriptionOrfilter.subscriptionOrFilterId === filterId
				&& isSameWebsiteSocket(subscriptionOrfilter.subscriptionCreatorSocket, socket)
				&& subscriptionOrfilter.type === 'eth_newFilter'
				&& calledInlastBlock > subscriptionOrfilter.calledInlastBlock
				? { ...subscriptionOrfilter, calledInlastBlock }
				: subscriptionOrfilter),
			reply: { uniqueRequestIdentifier, type: 'result' as const, method: 'eth_getFilterChanges' as const, result: logs },
		}))
	})
}

export async function getEthFilterLogs(socket: WebsiteSocket, filterId: string, ethereumClientService: EthereumClientService, requestAbortController: AbortController | undefined, simulationState: ResolvedExecutionSimulationState) {
	const filtersAndSubscriptions = await getEthereumSubscriptionsAndFilters()
	const filter = filtersAndSubscriptions.find((filter) => filter.subscriptionOrFilterId === filterId && isSameWebsiteSocket(filter.subscriptionCreatorSocket, socket))
	if (filter === undefined || filter.type !== 'eth_newFilter') return undefined
	if (filter.params.params[0].blockHash !== undefined) throw new Error('blockHash not supported for this method')
	return await getSimulatedLogs(ethereumClientService, requestAbortController, simulationState, filter.params.params[0])
}
