import type { WebsiteTabConnections } from '../types/user-interface-types.js'
import type { PopupOrTabId } from '../types/websiteAccessTypes.js'
import { getPopupOrTabById, getPopupOrTabKey, isDialogOwnedByThisWorker } from '../utils/popupOrTab.js'
import { doesUniqueRequestIdentifiersMatch, type UniqueRequestIdentifier } from '../utils/requests.js'
import type { InterceptedRequestForward } from '../types/interceptor-messages.js'
import { type DialogRequestStorageKey, runWithDialogRequestLock } from './dialogRequestLock.js'
import { hasOwnKey } from '../utils/typescript.js'
import { isBridgeRequestActive } from './activeBridgeRequests.js'
import { reportLocalRecovery } from '../utils/errorReports.js'
import { replyToInterceptedRequest } from './messageSending.js'
import { getPendingTerminalReplies } from './pendingTerminalReplies.js'
import { attemptQueuedTerminalReplyDelivery, queueTerminalReply, watchTerminalReplyDelivery } from './terminalReplyDelivery.js'
import { clearChainChangeConfirmationPromiseIfOwnedBy, clearFetchSimulationStackRequestPromiseIfOwnedBy, getChainChangeConfirmationPromise, getFetchSimulationStackRequestPromise, getPendingAccessRequests, updatePendingAccessRequests } from './dialogRequestStorage.js'
import { getPendingTransactionsAndMessages } from './requestStateStorage.js'
import { Semaphore } from '../utils/semaphore.js'

const interrupted = (uniqueRequestIdentifier: UniqueRequestIdentifier, method: string) => ({
	type: 'result' as const, method, uniqueRequestIdentifier,
	error: { code: -32603, message: 'Extension interrupted before the request finished. Check the current state before retrying.' },
})

type StoredDialogRequest = {
	readonly uniqueRequestIdentifier: UniqueRequestIdentifier | undefined
	readonly method: string
	readonly popupOrTabId: PopupOrTabId
	readonly clear: () => Promise<unknown>
}

// Every storage key whose requests wait for a dialog must be listed here, which the type enforces, so the reconnect probe and the dialog recovery cannot disagree about who owns a request. Transactions and messages are separate because resolvePendingRequestsForMissingConfirmationWindows recovers them.
const dialogRequestReaders = {
	chainChangeConfirmationPromise: async () => {
		const stored = await getChainChangeConfirmationPromise()
		if (stored === undefined) return []
		const { uniqueRequestIdentifier, method } = stored.request
		return [{ uniqueRequestIdentifier, method, popupOrTabId: stored.popupOrTabId, clear: async () => await clearChainChangeConfirmationPromiseIfOwnedBy(uniqueRequestIdentifier) }]
	},
	fetchSimulationStackRequestPromise: async () => {
		const stored = await getFetchSimulationStackRequestPromise()
		if (stored === undefined) return []
		const { uniqueRequestIdentifier, popupOrTabId } = stored
		return [{ uniqueRequestIdentifier, method: 'interceptor_getSimulationStack', popupOrTabId, clear: async () => await clearFetchSimulationStackRequestPromiseIfOwnedBy(uniqueRequestIdentifier) }]
	},
	pendingInterceptorAccessRequests: async () => (await getPendingAccessRequests()).map(({ request, accessRequestId, popupOrTabId }) => ({
		uniqueRequestIdentifier: request?.uniqueRequestIdentifier,
		method: request?.method ?? 'eth_requestAccounts',
		popupOrTabId,
		clear: async () => await updatePendingAccessRequests(async (requests) => requests.filter((item) => item.accessRequestId !== accessRequestId || getPopupOrTabKey(item.popupOrTabId) !== getPopupOrTabKey(popupOrTabId))),
	})),
	// The website is answered when the asset is queued, so no reply waits for this dialog. recoverWatchAssetQueue reopens it.
	pendingWatchAssetRequests: async () => [],
} satisfies Record<DialogRequestStorageKey, () => Promise<readonly StoredDialogRequest[]>>
const dialogRequestStorageKeys = Object.keys(dialogRequestReaders).filter((key) => hasOwnKey(dialogRequestReaders, key))

// Acknowledgement only confirms transport. Never resend an external operation whose outcome was lost. Pending dialogs and the outbox still own their replies. Call this as soon as the probe arrives: the saved replies are flushed once the connection is ready, and one delivered from then on answers the probe.
export async function recoverAcknowledgedRequest(connections: WebsiteTabConnections, id: UniqueRequestIdentifier, method: string, connectionReady: Promise<unknown> = Promise.resolve()) {
	const delivery = watchTerminalReplyDelivery(id)
	try {
		await connectionReady
		if (await isRequestStillOwned(id) || delivery.wasDelivered()) return
		const reply = interrupted(id, method)
		// The listener retains the probe until it sees a terminal result. Never replace a concurrently committed outbox entry with this fallback.
		replyToInterceptedRequest(connections, reply)
		await reportLocalRecovery(new Error('Unsettled bridge request'), { code: 'bridge_request_interrupted', message: reply.error.message })
	} finally {
		delivery.stop()
	}
}

// Whether a running handler, a pending dialog or the outbox will still answer the request.
async function isRequestStillOwned(id: UniqueRequestIdentifier) {
	if (isBridgeRequestActive(id)) return true
	const matches = (other: UniqueRequestIdentifier | undefined) => other !== undefined && doesUniqueRequestIdentifiersMatch(id, other)
	if ((await getPendingTransactionsAndMessages()).some((item) => matches(item.uniqueRequestIdentifier))) return true
	for (const storageKey of dialogRequestStorageKeys) {
		if ((await dialogRequestReaders[storageKey]()).some((item) => matches(item.uniqueRequestIdentifier))) return true
	}
	if ((await getPendingTerminalReplies()).some((reply) => matches(reply.uniqueRequestIdentifier))) return true
	// Answering a dialog may have moved the request from storage into an active handler during the reads above.
	return isBridgeRequestActive(id)
}

// Dialogs an earlier worker opened that were still open when recovery looked. This worker has no close handler for them, so closing one runs the recovery again. This does not record ownership: openPopupOrTab registers every dialog this worker opens, and an owned dialog is never recovered here.
const openDialogsOfEarlierWorker = new Set<string>()
const recoveryLock = new Semaphore(1)

// Only adopts dialogs left over from an earlier worker. A retried startup recovery can run after this worker opened dialogs, which have live waiters and close callbacks of their own.
export async function recoverDialogWindows(connections: WebsiteTabConnections, closed?: PopupOrTabId) {
	await recoveryLock.execute(async () => {
		if (closed !== undefined && !openDialogsOfEarlierWorker.has(getPopupOrTabKey(closed))) return
		const isAbandoned = async (target: PopupOrTabId) => {
			if (isDialogOwnedByThisWorker(target)) return false
			if (closed !== undefined) return getPopupOrTabKey(closed) === getPopupOrTabKey(target)
			if (await getPopupOrTabById(target) === undefined) return true
			openDialogsOfEarlierWorker.add(getPopupOrTabKey(target))
			return false
		}
		for (const storageKey of dialogRequestStorageKeys) {
			const queuedReplies = await runWithDialogRequestLock(storageKey, async () => {
				const queuedReplies: InterceptedRequestForward[] = []
				for (const { uniqueRequestIdentifier, method, popupOrTabId, clear } of await dialogRequestReaders[storageKey]()) {
					if (!await isAbandoned(popupOrTabId)) continue
					if (uniqueRequestIdentifier === undefined) {
						await clear()
						continue
					}
					const prior = (await getPendingTerminalReplies()).find((reply) => doesUniqueRequestIdentifiersMatch(uniqueRequestIdentifier, reply.uniqueRequestIdentifier))
					// The user can answer a dialog just before it closes, and a reconnected page can send its request again. The running handler then answers the request, and it cannot start doing so before this lock is released.
					if (isBridgeRequestActive(uniqueRequestIdentifier)) continue
					const reply = prior ?? interrupted(uniqueRequestIdentifier, method)
					await queueTerminalReply(reply)
					await clear()
					queuedReplies.push(reply)
				}
				return queuedReplies
			})
			for (const reply of queuedReplies) await attemptQueuedTerminalReplyDelivery(connections, reply.uniqueRequestIdentifier)
		}
		if (closed !== undefined) openDialogsOfEarlierWorker.delete(getPopupOrTabKey(closed))
	})
}
