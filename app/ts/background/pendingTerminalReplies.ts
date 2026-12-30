import { InterceptedRequestForward } from '../types/interceptor-messages.js'
import { reportLocalRecovery } from '../utils/errorReports.js'
import { serialize } from '../types/wire-types.js'
import { doesTabExist, doesUniqueRequestIdentifiersMatch, getUniqueRequestIdentifierString, type UniqueRequestIdentifier } from '../utils/requests.js'
import { Semaphore } from '../utils/semaphore.js'
import { type CombinedLocalStorageItems, browserStorageLocalSafeParseGet, browserStorageLocalSet, browserStorageLocalSetTogether } from '../utils/storageUtils.js'

const pendingTerminalRepliesSemaphore = new Semaphore(1)

// A reply can be replaced under its request identifier while it is being delivered. Each saved reply gets its own generation, so finishing the older delivery cannot remove the newer reply. Deliveries end with this background lifetime, so generations are not persisted; a reply saved by an earlier lifetime has generation 0.
const terminalReplyGenerations = new Map<string, number>()
let lastTerminalReplyGeneration = 0

export const getTerminalReplyGeneration = (id: UniqueRequestIdentifier) => terminalReplyGenerations.get(getUniqueRequestIdentifierString(id)) ?? 0

function startTerminalReplyGeneration(id: UniqueRequestIdentifier) {
	lastTerminalReplyGeneration += 1
	terminalReplyGenerations.set(getUniqueRequestIdentifierString(id), lastTerminalReplyGeneration)
}

const isSameTerminalReply = (first: InterceptedRequestForward, second: InterceptedRequestForward) => JSON.stringify(serialize(InterceptedRequestForward, first)) === JSON.stringify(serialize(InterceptedRequestForward, second))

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
	// One write, so a restart cannot copy the same unreadable replies again.
	await browserStorageLocalSetTogether({ pendingTerminalReplies: recovered }, { kind: 'unsupportedTerminalReplies', entries: unsupported })
	await reportLocalRecovery(validationError, {
		source: 'pending_terminal_replies',
		code: 'pending_terminal_replies_corrupt',
		message: 'Quarantined unreadable terminal replies and preserved valid replies.',
	})
	return recovered
}

async function updatePendingTerminalReplies(update: (pendingReplies: readonly InterceptedRequestForward[]) => readonly InterceptedRequestForward[]) {
	return await pendingTerminalRepliesSemaphore.execute(async () => {
		const previousReplies = await readPendingTerminalReplies()
		const pendingTerminalReplies = update(previousReplies)
		await browserStorageLocalSet({ pendingTerminalReplies })
		const remaining = new Set(pendingTerminalReplies.map((reply) => getUniqueRequestIdentifierString(reply.uniqueRequestIdentifier)))
		for (const { uniqueRequestIdentifier } of previousReplies) {
			const identifier = getUniqueRequestIdentifierString(uniqueRequestIdentifier)
			if (!remaining.has(identifier)) terminalReplyGenerations.delete(identifier)
		}
		return pendingTerminalReplies
	})
}

// The states that end together with a reply. Listing a key here lets the module that owns it save it through the outbox, so other modules' keys cannot be written past their own locks.
type ConcludedState = Required<Pick<CombinedLocalStorageItems, 'pendingTransactionsAndMessages'>> | Required<Pick<CombinedLocalStorageItems, 'ethereumSubscriptionsAndFilters'>>

// The only way to save a terminal reply together with the state it concludes, in one storage write. Only the module that owns that state calls this, holding the state's lock while it prepares both. The outbox lock is only held for the write itself and runs no caller code, so it is always the last lock taken and cannot be part of a deadlock.
export async function saveTerminalReplyWithState(reply: InterceptedRequestForward, concludedState: ConcludedState) {
	const id = reply.uniqueRequestIdentifier
	await pendingTerminalRepliesSemaphore.execute(async () => {
		const otherReplies = (await readPendingTerminalReplies()).filter((other) => !doesUniqueRequestIdentifiersMatch(other.uniqueRequestIdentifier, id))
		await browserStorageLocalSetTogether({ ...concludedState, pendingTerminalReplies: [...otherReplies, reply] })
		startTerminalReplyGeneration(id)
	})
}

// Saving the same reply again keeps its generation, so producers that raced to answer one request share one delivery.
export async function appendPendingTerminalReply(reply: InterceptedRequestForward) {
	await pendingTerminalRepliesSemaphore.execute(async () => {
		const replies = await readPendingTerminalReplies()
		const isForSameRequest = (other: InterceptedRequestForward) => doesUniqueRequestIdentifiersMatch(other.uniqueRequestIdentifier, reply.uniqueRequestIdentifier)
		const saved = replies.find(isForSameRequest)
		if (saved !== undefined && isSameTerminalReply(saved, reply)) return
		await browserStorageLocalSet({ pendingTerminalReplies: [...replies.filter((other) => !isForSameRequest(other)), reply] })
		startTerminalReplyGeneration(reply.uniqueRequestIdentifier)
	})
}

export async function getSavedTerminalReply(id: UniqueRequestIdentifier) {
	return await pendingTerminalRepliesSemaphore.execute(async () => {
		const reply = (await readPendingTerminalReplies()).find((pendingReply) => doesUniqueRequestIdentifiersMatch(pendingReply.uniqueRequestIdentifier, id))
		return reply === undefined ? undefined : { reply, generation: getTerminalReplyGeneration(id) }
	})
}

export async function removeDeliveredTerminalReply(id: UniqueRequestIdentifier, deliveredGeneration: number) {
	await updatePendingTerminalReplies((pendingReplies) => getTerminalReplyGeneration(id) === deliveredGeneration
		? pendingReplies.filter((reply) => !doesUniqueRequestIdentifiersMatch(reply.uniqueRequestIdentifier, id))
		: pendingReplies)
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
