import type { InterceptedRequestForward } from '../types/interceptor-messages.js'
import type { WebsiteTabConnections } from '../types/user-interface-types.js'
import { sendInitialSubscriptionMessages } from '../simulation/services/EthereumSubscriptionService.js'
import { reportUnexpectedError } from '../utils/errors.js'

// Work that may only run once the page has a saved reply, by method. The delivery runs it exactly where it records a reply as delivered, so it does not matter whether the request's own handler or a reconnect delivered the reply.
async function runFollowUp(websiteTabConnections: WebsiteTabConnections, reply: InterceptedRequestForward) {
	if (reply.type !== 'result' || !('result' in reply)) return
	switch (reply.method) {
		case 'eth_subscribe': return await sendInitialSubscriptionMessages(websiteTabConnections, reply.uniqueRequestIdentifier.requestSocket, reply.result)
		default: return
	}
}

// The request is already answered, so a failure here is only reported and never becomes a second reply.
export async function runTerminalReplyFollowUp(websiteTabConnections: WebsiteTabConnections, reply: InterceptedRequestForward) {
	try {
		await runFollowUp(websiteTabConnections, reply)
	} catch (error: unknown) {
		await reportUnexpectedError(error)
	}
}
