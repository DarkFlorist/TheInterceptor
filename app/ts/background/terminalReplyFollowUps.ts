import type { InterceptedRequestForward } from '../types/interceptor-messages.js'
import type { WebsiteTabConnections } from '../types/user-interface-types.js'
import { sendInitialSubscriptionMessages } from '../simulation/services/EthereumSubscriptionService.js'
import { reportUnexpectedError } from '../utils/errors.js'

// The registry of work that may only run once the page has a saved reply. It is looked up by the method in the saved reply and not passed in by the request's handler, because the handler and its callbacks are gone when a restarted worker delivers the reply. The delivery itself knows no methods.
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
