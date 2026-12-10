import { getHtmlFile } from './backgroundUtils.js'
import { getImportedSafeReviewOwner } from './popupMessageAuthorization.js'
import { PopupMessage, type Settings } from '../types/interceptor-messages.js'
import { PopupReplyOption } from '../types/interceptor-reply-messages.js'
import type { WebsiteTabConnections } from '../types/user-interface-types.js'
import type { SimulationServicesOwner } from '../simulation/serviceLifecycle.js'
import { METAMASK_ERROR_FAILED_TO_PARSE_REQUEST } from '../utils/constants.js'
import { isExpectedInfrastructureError } from '../utils/errors.js'
import type { PublishRpcConnectionStatus } from './rpcSlowRequestTracking.js'
import { dispatchPopupMessage } from './popupMessageDispatcher.js'
import { getConfirmTransactionAbortController } from './confirmTransactionSimulation.js'
import { resetSimulationStateFromConfig } from './activeSettings.js'

const simulationAbortController = new AbortController()

export async function popupMessageHandler(
	websiteTabConnections: WebsiteTabConnections,
	simulationServicesOwner: SimulationServicesOwner,
	request: unknown,
	settings: Settings,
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
	const importReviewOwner = maybeParsedRequest.value.method === 'popup_importSimulationStack' ? getImportedSafeReviewOwner(sender, browser.runtime.id, browser.runtime.getURL(getHtmlFile('simulationStack'))) : undefined
	if (maybeParsedRequest.value.method === 'popup_importSimulationStack' && importReviewOwner === undefined) return PopupReplyOption.serialize({ type: 'ImportSimulationStackReply', ok: false, message: 'Import stacks from the extension stack page.' })
	try {
		const requestReply = await dispatchPopupMessage({
			websiteTabConnections,
			importReviewOwner,
			simulationServicesOwner,
			settings,
			publishRpcConnectionStatus,
			simulationAbortController,
			confirmTransactionAbortController: getConfirmTransactionAbortController(),
			resetSimulationState: async () => await resetSimulationStateFromConfig(simulationServicesOwner),
		}, maybeParsedRequest.value)
		if (requestReply === undefined) return undefined
		return PopupReplyOption.serialize(requestReply)
	} catch(error: unknown) {
		if (isExpectedInfrastructureError(error)) return
		throw error
	}
}
