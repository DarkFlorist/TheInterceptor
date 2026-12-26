import type { EthereumSubscriptionsAndFilters } from '../types/visualizer-types.js'
import { InterceptedRequestForward } from '../types/interceptor-messages.js'
import { reportLocalRecovery } from '../utils/errors.js'
import { doesTabExist, doesUniqueRequestIdentifiersMatch, type UniqueRequestIdentifier } from '../utils/requests.js'
import { Semaphore } from '../utils/semaphore.js'
import { quarantineQueueEntries, browserStorageLocalSafeParseGet, browserStorageLocalSet } from '../utils/storageUtils.js'

const pendingTerminalRepliesSemaphore = new Semaphore(1)

export async function getPendingTerminalReplies() {
	return await pendingTerminalRepliesSemaphore.execute(readPendingTerminalReplies)
}

async function readPendingTerminalReplies(): Promise<readonly InterceptedRequestForward[]> {
	const parsedStorage = await browserStorageLocalSafeParseGet('pendingTerminalReplies')
	if (parsedStorage !== undefined) return parsedStorage.pendingTerminalReplies ?? []
	const validationError = new Error('Stored pending terminal replies failed runtime validation.')
	const { pendingTerminalReplies: raw } = await browser.storage.local.get('pendingTerminalReplies')
	const recovered: InterceptedRequestForward[] = []
	const unsupported: unknown[] = []
	for (const item of Array.isArray(raw) ? raw : [raw]) {
		const parsed = InterceptedRequestForward.safeParse(item)
		if (parsed.success) recovered.push(parsed.value)
		else unsupported.push(item)
	}
	await quarantineQueueEntries({ pendingTerminalReplies: recovered }, unsupported)
	await reportLocalRecovery(validationError, {
		source: 'pending_terminal_replies',
		code: 'pending_terminal_replies_corrupt',
		message: 'Quarantined unreadable terminal replies and preserved valid replies.',
	})
	return recovered
}

async function updatePendingTerminalReplies(update: (pendingReplies: readonly InterceptedRequestForward[]) => readonly InterceptedRequestForward[]) {
	return await pendingTerminalRepliesSemaphore.execute(async () => {
		const pendingTerminalReplies = update(await readPendingTerminalReplies())
		await browserStorageLocalSet({ pendingTerminalReplies })
		return pendingTerminalReplies
	})
}

export async function withPendingTerminalReplies<T>(commit: (replies: readonly InterceptedRequestForward[]) => Promise<T>) {
	return await pendingTerminalRepliesSemaphore.execute(async () => await commit(await readPendingTerminalReplies()))
}

export async function commitSubscriptionReply(ethereumSubscriptionsAndFilters: EthereumSubscriptionsAndFilters, reply: InterceptedRequestForward) {
	await withPendingTerminalReplies(async (replies) => {
		const otherReplies = replies.filter((item) => !doesUniqueRequestIdentifiersMatch(item.uniqueRequestIdentifier, reply.uniqueRequestIdentifier))
		await browserStorageLocalSet({ ethereumSubscriptionsAndFilters, pendingTerminalReplies: [...otherReplies, reply] })
	})
}

export async function appendPendingTerminalReply(reply: InterceptedRequestForward) {
	await updatePendingTerminalReplies((pendingReplies) => [
		...pendingReplies.filter((pendingReply) => !doesUniqueRequestIdentifiersMatch(pendingReply.uniqueRequestIdentifier, reply.uniqueRequestIdentifier)),
		reply,
	])
}

export async function removePendingTerminalReply(uniqueRequestIdentifier: UniqueRequestIdentifier) {
	await updatePendingTerminalReplies((pendingReplies) => pendingReplies.filter((reply) => !doesUniqueRequestIdentifiersMatch(reply.uniqueRequestIdentifier, uniqueRequestIdentifier)))
}

export async function removePendingTerminalRepliesForTab(tabId: number) {
	await updatePendingTerminalReplies((pendingReplies) => pendingReplies.filter((reply) => reply.uniqueRequestIdentifier.requestSocket.tabId !== tabId))
}

export async function prunePendingTerminalRepliesForMissingTabs() {
	const pendingReplies = await getPendingTerminalReplies()
	const tabIds = [...new Set(pendingReplies.map((reply) => reply.uniqueRequestIdentifier.requestSocket.tabId))]
	const missingTabIds = new Set<number>()
	for (const tabId of tabIds) {
		if (!await doesTabExist(tabId)) missingTabIds.add(tabId)
	}
	if (missingTabIds.size === 0) return 0
	const remainingReplies = await updatePendingTerminalReplies((replies) => replies.filter((reply) => !missingTabIds.has(reply.uniqueRequestIdentifier.requestSocket.tabId)))
	return pendingReplies.length - remainingReplies.length
}
