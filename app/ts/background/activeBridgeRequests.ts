import { getUniqueRequestIdentifierString, type UniqueRequestIdentifier } from '../utils/requests.js'

// Handling can nest for the same request, for example when the access resolution replays it, so each request counts its running handlers.
const activeHandlerCounts = new Map<string, number>()

export const isBridgeRequestActive = (id: UniqueRequestIdentifier) => activeHandlerCounts.has(getUniqueRequestIdentifierString(id))

// Until the returned function is called, this worker still owes the requests an answer, so a reconnecting page must not be told that they were interrupted.
export function markBridgeRequestsActive(ids: readonly UniqueRequestIdentifier[]) {
	const keys = ids.map(getUniqueRequestIdentifierString)
	for (const key of keys) activeHandlerCounts.set(key, (activeHandlerCounts.get(key) ?? 0) + 1)
	return () => {
		for (const key of keys) {
			const remaining = (activeHandlerCounts.get(key) ?? 0) - 1
			if (remaining > 0) activeHandlerCounts.set(key, remaining)
			else activeHandlerCounts.delete(key)
		}
	}
}

export async function runWithActiveBridgeRequest<T>(id: UniqueRequestIdentifier, handle: () => Promise<T>): Promise<T> {
	const release = markBridgeRequestsActive([id])
	try {
		return await handle()
	} finally {
		release()
	}
}
