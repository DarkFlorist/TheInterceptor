import { InterceptedRequestForward } from '../types/interceptor-messages.js'
import { reportLocalRecovery } from '../utils/errors.js'
import { doesTabExist, doesUniqueRequestIdentifiersMatch, type UniqueRequestIdentifier } from '../utils/requests.js'
import { Semaphore } from '../utils/semaphore.js'
import { type TerminalReplyCompanionState, quarantineQueueEntries, browserStorageLocalSafeParseGet, browserStorageLocalSet, browserStorageLocalSetWithTerminalReplies } from '../utils/storageUtils.js'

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

// The only way to save a terminal reply together with the state it concludes, in one storage write. It owns the outbox lock, so callers have no lock to hold beforehand. Two lock orders are in use and must not be reversed: subscription updates hold their lock before calling this function, and confirmations take the pending request lock inside `prepare`, so that lock must never be held by the caller.
export async function commitWithTerminalReply<T>(id: UniqueRequestIdentifier, prepare: (existingReply: InterceptedRequestForward | undefined, commit: (reply: InterceptedRequestForward, companionState: TerminalReplyCompanionState) => Promise<void>) => Promise<T>) {
	return await pendingTerminalRepliesSemaphore.execute(async () => {
		const replies = await readPendingTerminalReplies()
		const isForRequest = (reply: InterceptedRequestForward) => doesUniqueRequestIdentifiersMatch(reply.uniqueRequestIdentifier, id)
		return await prepare(replies.find(isForRequest), async (reply, companionState) => {
			await browserStorageLocalSetWithTerminalReplies(companionState, [...replies.filter((other) => !isForRequest(other)), reply])
		})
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
