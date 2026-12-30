import { authorizePopupMessage } from './popupMessageAuthorization.js'
import { PopupMessage } from '../types/interceptor-messages.js'
import { PopupReplyOption } from '../types/interceptor-reply-messages.js'
import type { WebsiteTabConnections } from '../types/user-interface-types.js'
import type { SimulationServicesOwner } from '../simulation/serviceLifecycle.js'
import { METAMASK_ERROR_FAILED_TO_PARSE_REQUEST } from '../utils/constants.js'
import { isExpectedInfrastructureError } from '../utils/errors.js'
import { isRpcConfigurationUnavailableError } from '../utils/rpcConfigurationError.js'
import type { PublishRpcConnectionStatus } from './rpcSlowRequestTracking.js'
import { dispatchPopupMessage } from './popupMessageDispatcher.js'
import { getConfirmTransactionAbortController } from './confirmTransactionSimulation.js'
import { resetSimulationStateFromConfig } from './activeSettings.js'

const simulationAbortController = new AbortController()

export async function popupMessageHandler(
	websiteTabConnections: WebsiteTabConnections,
	simulationServicesOwner: SimulationServicesOwner,
	request: unknown,
	publishRpcConnectionStatus: PublishRpcConnectionStatus,
	sender?: browser.runtime.MessageSender,
) {
	const maybeParsedRequest = PopupMessage.safeParse(request)
	if (maybeParsedRequest.success === false) {
		console.warn({ request })
		console.warn(maybeParsedRequest.fullError)
		return {
			error: {
				message: maybeParsedRequest.fullError === undefined ? 'Unknown parsing error' : maybeParsedRequest.fullError.toString(),
				code: METAMASK_ERROR_FAILED_TO_PARSE_REQUEST,
			}
		}
	}
	const authorization = authorizePopupMessage(maybeParsedRequest.value.method, sender)
	if (!authorization.authorized) return PopupReplyOption.serialize(authorization.reply)
	try {
		const requestReply = await dispatchPopupMessage({
			websiteTabConnections,
			simulationServicesOwner,
			publishRpcConnectionStatus,
			simulationAbortController,
			confirmTransactionAbortController: getConfirmTransactionAbortController(),
			resetSimulationState: async () => await resetSimulationStateFromConfig(simulationServicesOwner),
		}, maybeParsedRequest.value, authorization.callerIdentity)
		if (requestReply === undefined) return undefined
		return PopupReplyOption.serialize(requestReply)
	} catch(error: unknown) {
		// Network-dependent reads can stop here while RPC settings are unavailable. Repair requests use a snapshot instead.
		if (isExpectedInfrastructureError(error) || isRpcConfigurationUnavailableError(error)) return
		throw error
	}
}
