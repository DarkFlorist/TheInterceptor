import type { InterceptedRequestForward } from '../types/interceptor-messages.js'
import type { EthereumJsonRpcRequest } from '../types/JsonRpc-types.js'
import type { WebsiteTabConnections } from '../types/user-interface-types.js'
import { sendInitialSubscriptionMessages } from '../simulation/services/EthereumSubscriptionService.js'
import { reportUnexpectedError } from '../utils/errors.js'
import type { WebsiteSocket } from '../utils/requests.js'
import { hasOwnKey } from '../utils/typescript.js'

type FollowUp = (websiteTabConnections: WebsiteTabConnections, socket: WebsiteSocket, result: unknown) => Promise<void>

// The work that may only run once the page has a saved successful reply, by method. Most methods have none. It is looked up by the method in the saved reply and not passed in by the request's handler, because the handler and its callbacks are gone when a restarted worker delivers the reply.
const followUps = {
	eth_subscribe: sendInitialSubscriptionMessages,
} satisfies Partial<Record<EthereumJsonRpcRequest['method'], FollowUp>>

// The request is already answered, so a failure here is only reported and never becomes a second reply.
export async function runTerminalReplyFollowUp(websiteTabConnections: WebsiteTabConnections, reply: InterceptedRequestForward) {
	if (reply.type !== 'result' || !('result' in reply) || !hasOwnKey(followUps, reply.method)) return
	try {
		await followUps[reply.method](websiteTabConnections, reply.uniqueRequestIdentifier.requestSocket, reply.result)
	} catch (error: unknown) {
		await reportUnexpectedError(error)
	}
}
