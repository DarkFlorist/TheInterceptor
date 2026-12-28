import { getUniqueRequestIdentifierString, type UniqueRequestIdentifier } from '../utils/requests.js'

// A request this worker still has to answer is owned either by storage (a pending dialog or a queued reply) or by a running handler listed here. It enters memory in only two ways, and each marks it once:
// - The port listener receives it from the page and keeps it marked until its handler returns.
// - Answering a dialog takes it out of storage. The dialog keeps it marked until it is replied to, replayed or saved as a queued reply.
// Code that runs inside a handler therefore needs no marking of its own.
// Both can overlap, for example while the original handler still waits for its dialog, so each request counts its marks.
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
