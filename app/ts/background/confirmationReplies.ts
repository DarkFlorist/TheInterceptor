import type { PendingRequestInstance, PendingTransactionOrSignableMessage } from '../types/accessRequest.js'
import type { InterceptedRequestForward } from '../types/interceptor-messages.js'
import { EthereumBytes32 } from '../types/wire-types.js'
import { METAMASK_ERROR_BLANKET_ERROR } from '../utils/constants.js'
import type { ConfirmationReceiptLookup } from './requestStateStorage.js'
import { finishPendingRequestInstance } from './requestStateStorage.js'
import { queueTerminalReplySavedBy } from './terminalReplyDelivery.js'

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

// Queues the reply that ends the pending request and removes the request in the same storage write. Returns the saved reply, or undefined when the instance is no longer pending. A reply already saved under the same page request id belongs to an earlier instance, because this write is what ends an instance, so it is replaced and never consulted.
export async function queueConfirmationReply(instance: PendingRequestInstance, proposed: InterceptedRequestForward) {
	return await queueTerminalReplySavedBy(instance.uniqueRequestIdentifier, async () => await finishPendingRequestInstance(instance, (request, receipt) => chooseConfirmationReply(request, receipt, proposed)))
}
