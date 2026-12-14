import { requestSafeStackExecution } from '../safeStackExecution.js'
import { requestGnosisSafeContractState } from '../gnosisSafeContractState.js'
import { popupAuthorizedSnapshotMessageHandler, popupSnapshotMessageHandler, type PopupMessageHandlerMap } from '../popupMessageHandlerRegistry.js'

export const gnosisSafePopupMessageHandlers = {
	popup_safeExecution: popupAuthorizedSnapshotMessageHandler('popup_safeExecution', async (context, request) => await requestSafeStackExecution(context.services.ethereum, context.websiteTabConnections, request.data, request.wallet, request.retry)),
	popup_requestSafeContractState: popupSnapshotMessageHandler('popup_requestSafeContractState', async (context, request) => {
		const { ethereum } = context.services
		return await requestGnosisSafeContractState(ethereum, request)
	}),
} satisfies Partial<PopupMessageHandlerMap>
