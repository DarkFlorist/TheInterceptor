import type { PendingRequestInstance, PendingTransactionOrSignableMessage } from '../types/accessRequest.js'
import type { InterceptedRequestForward } from '../types/interceptor-messages.js'
import { EthereumBytes32 } from '../types/wire-types.js'
import { METAMASK_ERROR_BLANKET_ERROR } from '../utils/constants.js'
import { reportLocalRecovery } from '../utils/errors.js'
import { serializeLocalStorageItems2 } from '../utils/storageUtils.js'
import { saveTerminalReplyWithState } from './pendingTerminalReplies.js'
import { finishPendingRequestInstance, getConfirmationReceipt } from './storageVariables.js'

type ConfirmationReceiptLookup = { readonly status: 'missing' | 'unreadable' } | { readonly status: 'found', readonly result: string }

// Receipts live in the large state store, whose outage must not keep a request from being closed. Only the lookup is guarded, so every caught error means that the receipt could not be read.
export async function lookUpConfirmationReceipt(instance: PendingRequestInstance): Promise<ConfirmationReceiptLookup> {
	try {
		const result = await getConfirmationReceipt(instance)
		return result === undefined ? { status: 'missing' } : { status: 'found', result }
	} catch (error) {
		await reportLocalRecovery(error, { code: 'confirmation_receipt_unreadable', message: 'Could not check whether a pending request was already added to the simulation.' })
		return { status: 'unreadable' }
	}
}

// Rebuilds the reply of a request whose operation was already added to the simulation stack.
export function createReplyFromReceipt(request: PendingTransactionOrSignableMessage, result: string): InterceptedRequestForward {
	const original = request.originalRequestParameters
	const common = { type: 'result' as const, uniqueRequestIdentifier: request.uniqueRequestIdentifier }
	return original.method === 'eth_sendRawTransaction' || original.method === 'eth_sendTransaction'
		? { ...original, ...common, result: EthereumBytes32.parse(result) }
		: { ...original, ...common, result }
}

// A committed receipt wins over any later decision. Without a readable receipt a success still stands, but an error must not claim that nothing was added to the simulation.
function chooseConfirmationReply(request: PendingTransactionOrSignableMessage, receipt: ConfirmationReceiptLookup, proposed: InterceptedRequestForward): InterceptedRequestForward {
	if (receipt.status === 'found') return createReplyFromReceipt(request, receipt.result)
	if (receipt.status === 'missing' || !('error' in proposed) || proposed.error === undefined) return proposed
	return {
		...request.originalRequestParameters,
		type: 'result',
		uniqueRequestIdentifier: request.uniqueRequestIdentifier,
		error: { code: METAMASK_ERROR_BLANKET_ERROR, message: 'Request closed, but The Interceptor could not check whether it was already added to the simulation. Check the simulation before retrying.' },
	}
}

// Removes the pending request and saves its reply in one storage write. Returns the saved reply, or undefined when the instance is no longer pending. A reply already saved under the same page request id belongs to an earlier instance, because this write is what ends an instance, so it is replaced and never consulted.
export async function finishPendingConfirmation(instance: PendingRequestInstance, proposed: InterceptedRequestForward) {
	return await finishPendingRequestInstance(instance, async (request, remainingRequests) => {
		const reply = chooseConfirmationReply(request, await lookUpConfirmationReceipt(request), proposed)
		await saveTerminalReplyWithState(reply, serializeLocalStorageItems2({ pendingTransactionsAndMessages: remainingRequests }))
		return reply
	})
}
