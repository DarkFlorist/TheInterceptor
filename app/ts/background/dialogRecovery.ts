import type { WebsiteTabConnections } from '../types/user-interface-types.js'
import type { PopupOrTabId } from '../types/websiteAccessTypes.js'
import { getPopupOrTabById } from '../utils/popupOrTab.js'
import { getUniqueRequestIdentifierString, doesUniqueRequestIdentifiersMatch, type UniqueRequestIdentifier } from '../utils/requests.js'
import { reportLocalRecovery } from '../utils/errors.js'
import { replyToInterceptedRequest } from './messageSending.js'
import { getPendingTerminalReplies } from './pendingTerminalReplies.js'
import { attemptQueuedTerminalReplyDelivery, queueTerminalReply } from './terminalReplyDelivery.js'
import { clearFetchSimulationStackRequestPromiseIfOwnedBy, getChainChangeConfirmationPromise, getFetchSimulationStackRequestPromise, getPendingAccessRequests, getPendingTransactionsAndMessages, setChainChangeConfirmationPromise, updatePendingAccessRequests } from './storageVariables.js'
import { Semaphore } from '../utils/semaphore.js'

const interrupted = (uniqueRequestIdentifier: UniqueRequestIdentifier, method: string) => ({
	type: 'result' as const, method, uniqueRequestIdentifier,
	error: { code: -32603, message: 'Extension interrupted before the request finished. Check the current state before retrying.' },
})

const activeBridgeRequests = new Set<string>()

export async function runActiveBridgeRequest(id: UniqueRequestIdentifier, handle: () => Promise<void>) {
	const key = getUniqueRequestIdentifierString(id)
	activeBridgeRequests.add(key)
	try {
		await handle()
	} finally {
		activeBridgeRequests.delete(key)
	}
}

// Acknowledgement only confirms transport. Never resend an external operation whose outcome was lost. Pending dialogs and the outbox still own their replies.
export async function recoverAcknowledgedRequest(connections: WebsiteTabConnections, id: UniqueRequestIdentifier, method: string) {
	if (activeBridgeRequests.has(getUniqueRequestIdentifierString(id))) return
	const matches = (other: UniqueRequestIdentifier | undefined) => other !== undefined && doesUniqueRequestIdentifiersMatch(id, other)
	if ((await getPendingTransactionsAndMessages()).some((item) => matches(item.uniqueRequestIdentifier))) return
	if ((await getPendingAccessRequests()).some((item) => matches(item.request?.uniqueRequestIdentifier))) return
	if (matches((await getChainChangeConfirmationPromise())?.request.uniqueRequestIdentifier)) return
	if (matches((await getFetchSimulationStackRequestPromise())?.uniqueRequestIdentifier)) return
	if ((await getPendingTerminalReplies()).some((reply) => matches(reply.uniqueRequestIdentifier))) return
	const reply = interrupted(id, method)
	// The listener retains the probe until it sees a terminal result. Never replace a concurrently committed outbox entry with this fallback.
	replyToInterceptedRequest(connections, reply)
	await reportLocalRecovery(new Error('Unsettled bridge request'), { code: 'bridge_request_interrupted', message: reply.error.message })
}

const restoredWindows = new Set<string>()
const windowKey = (target: PopupOrTabId) => `${ target.type }:${ target.id }`
const recoveryLock = new Semaphore(1)

// Only adopt windows that predate this worker. New dialogs have live waiters and close callbacks of their own.
export async function recoverDialogWindows(connections: WebsiteTabConnections, closed?: PopupOrTabId) {
	await recoveryLock.execute(async () => {
		if (closed !== undefined && !restoredWindows.has(windowKey(closed))) return
		const missing = async (target: PopupOrTabId) => {
			if (closed !== undefined) return windowKey(closed) === windowKey(target)
			if (await getPopupOrTabById(target) === undefined) return true
			restoredWindows.add(windowKey(target))
			return false
		}
		const finish = async (id: UniqueRequestIdentifier, method: string, clear: () => Promise<unknown>) => {
			const prior = (await getPendingTerminalReplies()).find((reply) => doesUniqueRequestIdentifiersMatch(id, reply.uniqueRequestIdentifier))
			const reply = prior ?? interrupted(id, method)
			await queueTerminalReply(reply)
			await clear()
			await attemptQueuedTerminalReplyDelivery(connections, reply)
		}
		const chain = await getChainChangeConfirmationPromise()
		if (chain !== undefined && await missing(chain.popupOrTabId)) {
			await finish(chain.request.uniqueRequestIdentifier, chain.request.method, async () => {
				const current = await getChainChangeConfirmationPromise()
				if (current !== undefined && doesUniqueRequestIdentifiersMatch(current.request.uniqueRequestIdentifier, chain.request.uniqueRequestIdentifier)) await setChainChangeConfirmationPromise(undefined)
			})
		}
		const stack = await getFetchSimulationStackRequestPromise()
		if (stack !== undefined && await missing(stack.popupOrTabId)) {
			await finish(stack.uniqueRequestIdentifier, 'interceptor_getSimulationStack', async () => await clearFetchSimulationStackRequestPromiseIfOwnedBy(stack.uniqueRequestIdentifier))
		}
		for (const entry of await getPendingAccessRequests()) {
			if (!await missing(entry.popupOrTabId)) continue
			const clear = async () => await updatePendingAccessRequests(async (requests) => requests.filter((item) => item.accessRequestId !== entry.accessRequestId || windowKey(item.popupOrTabId) !== windowKey(entry.popupOrTabId)))
			if (entry.request === undefined) await clear()
			else await finish(entry.request.uniqueRequestIdentifier, entry.request.method, clear)
		}
		if (closed !== undefined) restoredWindows.delete(windowKey(closed))
	})
}
