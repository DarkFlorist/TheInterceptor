import type { InterceptedRequestForward } from '../types/interceptor-messages.js'
import type { EthereumSubscriptionsAndFilters } from '../types/visualizer-types.js'
import { Semaphore } from '../utils/semaphore.js'
import { claimStorageKeys } from '../utils/ownedStorage.js'
import { browserStorageLocalGet } from '../utils/storageUtils.js'
import { saveTerminalReplyWithState } from './pendingTerminalReplies.js'

const storage = claimStorageKeys(['ethereumSubscriptionsAndFilters'])

const subscriptionsLock = new Semaphore(1)
export const getEthereumSubscriptionsAndFilters = async () => (await browserStorageLocalGet('ethereumSubscriptionsAndFilters')).ethereumSubscriptionsAndFilters ?? []

export async function updateEthereumSubscriptionsAndFilters(update: (previous: EthereumSubscriptionsAndFilters) => EthereumSubscriptionsAndFilters) {
	await subscriptionsLock.execute(async () => await storage.set({ ethereumSubscriptionsAndFilters: update(await getEthereumSubscriptionsAndFilters()) }))
}

// Saves the change and the reply that reports it in one storage write, and returns the saved reply.
export async function updateEthereumSubscriptionsAndFiltersWithReply<Reply extends InterceptedRequestForward>(update: (previous: EthereumSubscriptionsAndFilters) => { readonly subscriptions: EthereumSubscriptionsAndFilters, readonly reply: Reply }) {
	return await subscriptionsLock.execute(async () => {
		const { subscriptions, reply } = update(await getEthereumSubscriptionsAndFilters())
		await saveTerminalReplyWithState(reply, storage.prepare({ ethereumSubscriptionsAndFilters: subscriptions }))
		return reply
	})
}
