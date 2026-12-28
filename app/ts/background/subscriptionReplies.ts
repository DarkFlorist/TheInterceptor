import type { InterceptedRequestForward } from '../types/interceptor-messages.js'
import type { SubscriptionChange } from '../simulation/services/EthereumSubscriptionService.js'
import { serializeLocalStorageItems } from '../utils/storageUtils.js'
import { saveTerminalReplyWithState } from './pendingTerminalReplies.js'
import { changeEthereumSubscriptionsAndFiltersExclusively } from './storageVariables.js'

// If a worker stops after consuming a log range or allocating an id, the website's original request must still be answerable on reconnect, so the reply is saved in the same write as the change it reports. The result tells the request routing to deliver the saved reply instead of sending its own.
export const saveSubscriptionChangeWithReply = <Result, Reply extends InterceptedRequestForward>(createReply: (result: Result) => Reply) => async (change: SubscriptionChange<Result>) => {
	return await changeEthereumSubscriptionsAndFiltersExclusively(async (previous) => {
		const { subscriptions, result } = change(previous)
		const reply = createReply(result)
		await saveTerminalReplyWithState(reply, serializeLocalStorageItems({ ethereumSubscriptionsAndFilters: subscriptions }))
		return { kind: 'committed' as const, reply }
	})
}
