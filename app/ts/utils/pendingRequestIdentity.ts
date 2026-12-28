import type { PendingRequestInstance } from '../types/accessRequest.js'
import { doesUniqueRequestIdentifiersMatch, getUniqueRequestIdentifierString } from './requests.js'

// Page-selected request ids can be reused; a pending instance also includes the extension-generated identity.
export const isSamePendingRequestInstance = (first: PendingRequestInstance, second: PendingRequestInstance) => {
	return first.instanceId === second.instanceId && doesUniqueRequestIdentifiersMatch(first.uniqueRequestIdentifier, second.uniqueRequestIdentifier)
}

export const getPendingRequestInstanceKey = (instance: PendingRequestInstance) => JSON.stringify([instance.instanceId, getUniqueRequestIdentifierString(instance.uniqueRequestIdentifier)])
