import type { InterceptedRequestForward } from '../types/interceptor-messages.js'
import type { WebsiteTabConnections } from '../types/user-interface-types.js'
import { surfaceFailures } from '../utils/errors.js'
import { reportLocalRecovery } from '../utils/errorReports.js'
import { doesUniqueRequestIdentifiersMatch, getUniqueRequestIdentifierString, type UniqueRequestIdentifier, type WebsiteSocket } from '../utils/requests.js'
import { createScopedKeyedSerialExecutor } from '../utils/semaphore.js'
import { websiteSocketToString } from './backgroundUtils.js'
import { runTerminalReplyFollowUp } from './terminalReplyFollowUps.js'
import { deliverDurableReply } from './messageSending.js'
import { attemptSocketDeliveryAfterManifestV2Reconnect } from './manifestV2Reconnect.js'
import { appendPendingTerminalReply, getPendingTerminalReplies, getSavedTerminalReply, getTerminalReplyGeneration, removeDeliveredTerminalReply } from './pendingTerminalReplies.js'
import { createBackoffRetryScheduler } from '../utils/retryScheduler.js'

const terminalReplyProductions = new Map<string, { readonly generation: number, readonly delivery: Promise<boolean | undefined> }>()
const terminalReplyReservations = new Set<string>()
// The generation of the last delivered reply of each request whose producer has not learned about the delivery yet.
const completedTerminalReplies = new Map<string, number>()
// Delivery can wait for a page's receipt, so it is serialized per request: an unresponsive page must not hold back other replies.
const terminalReplyDeliveryScope = {}
const runTerminalReplyDeliverySerially = createScopedKeyedSerialExecutor<typeof terminalReplyDeliveryScope, string>()
const terminalReplyFlushRetries = new Map<string, { port: browser.runtime.Port, scheduler: ReturnType<typeof createBackoffRetryScheduler> }>()

const deliveryWatchers = new Set<(id: UniqueRequestIdentifier) => void>()

// Tells whether a reply to the request was delivered since the watch began. A delivered reply leaves the outbox, so the outbox alone cannot tell an answered request from a lost one.
export function watchTerminalReplyDelivery(id: UniqueRequestIdentifier) {
	let delivered = false
	const watcher = (deliveredId: UniqueRequestIdentifier) => { if (doesUniqueRequestIdentifiersMatch(deliveredId, id)) delivered = true }
	deliveryWatchers.add(watcher)
	return { wasDelivered: () => delivered, stop: () => { deliveryWatchers.delete(watcher) } }
}

async function finishPreviouslyDeliveredTerminalReply(id: UniqueRequestIdentifier, savedGeneration: number | undefined) {
	const identifier = getUniqueRequestIdentifierString(id)
	const completedGeneration = completedTerminalReplies.get(identifier)
	if (completedGeneration === undefined || (savedGeneration !== undefined && savedGeneration !== completedGeneration)) return false
	await removeDeliveredTerminalReply(id, completedGeneration)
	completedTerminalReplies.delete(identifier)
	return true
}

async function recordSuccessfulTerminalReplyDelivery(websiteTabConnections: WebsiteTabConnections, { reply, generation }: { readonly reply: InterceptedRequestForward, readonly generation: number }, keepCompletionMarker: boolean) {
	const id = reply.uniqueRequestIdentifier
	const identifier = getUniqueRequestIdentifierString(id)
	completedTerminalReplies.set(identifier, generation)
	for (const watcher of deliveryWatchers) watcher(id)
	try {
		await removeDeliveredTerminalReply(id, generation)
		if (!keepCompletionMarker) completedTerminalReplies.delete(identifier)
	} finally {
		// The page has the reply even when the outbox cleanup fails, and a later attempt only repeats the cleanup.
		await runTerminalReplyFollowUp(websiteTabConnections, reply)
	}
}

// Runs a save of the request's reply, which belongs to the flow that ends the request. The save returns undefined when it had nothing to answer. Saving only touches storage and must not wait for a delivery in progress. The reservation makes such a delivery leave its completion marker for this producer.
export async function queueTerminalReplySavedBy<Reply extends InterceptedRequestForward | undefined>(id: UniqueRequestIdentifier, save: () => Promise<Reply>) {
	const identifier = getUniqueRequestIdentifierString(id)
	terminalReplyReservations.add(identifier)
	try {
		const saved = await save()
		if (saved === undefined) terminalReplyReservations.delete(identifier)
		return saved
	} catch (error) {
		terminalReplyReservations.delete(identifier)
		throw error
	}
}

export async function queueTerminalReply(message: InterceptedRequestForward) {
	return await queueTerminalReplySavedBy(message.uniqueRequestIdentifier, async () => {
		await appendPendingTerminalReply(message)
		return message
	})
}

// Delivers the reply saved for the request. Returns undefined when nothing is saved, because a connecting port already flushed the reply, or when its receipt timed out and the delivery is retried.
export async function attemptQueuedTerminalReplyDelivery(websiteTabConnections: WebsiteTabConnections, id: UniqueRequestIdentifier) {
	const identifier = getUniqueRequestIdentifierString(id)
	const generation = getTerminalReplyGeneration(id)
	const existingProduction = terminalReplyProductions.get(identifier)
	if (existingProduction?.generation === generation) return await existingProduction.delivery
	const delivery = (async () => {
		const deliver = async () => await runTerminalReplyDeliverySerially(terminalReplyDeliveryScope, identifier, async () => {
			const saved = await getSavedTerminalReply(id)
			if (await finishPreviouslyDeliveredTerminalReply(id, saved?.generation)) return true
			if (saved === undefined) return undefined
			const outcome = await deliverDurableReply(websiteTabConnections, saved.reply)
			if (outcome === 'timeout') {
				const socket = id.requestSocket
				const port = websiteTabConnections.get(socket.tabId)?.connections[websiteSocketToString(socket)]?.port
				if (port !== undefined) await retrySocketFlush(websiteTabConnections, socket, port, new Error('Terminal reply receipt timed out.'))
				return undefined
			}
			if (outcome === true) await recordSuccessfulTerminalReplyDelivery(websiteTabConnections, saved, false)
			return outcome
		})
		return await attemptSocketDeliveryAfterManifestV2Reconnect(websiteTabConnections, id.requestSocket, deliver)
	})()
	const production = { generation, delivery }
	terminalReplyProductions.set(identifier, production)
	try {
		return await delivery
	} finally {
		// A newer reply may have started its own production, which then also owns the reservation.
		if (terminalReplyProductions.get(identifier) === production) {
			terminalReplyProductions.delete(identifier)
			terminalReplyReservations.delete(identifier)
		}
	}
}

export async function queueTerminalReplyAndAttemptDelivery(websiteTabConnections: WebsiteTabConnections, message: InterceptedRequestForward) {
	await queueTerminalReply(message)
	return await attemptQueuedTerminalReplyDelivery(websiteTabConnections, message.uniqueRequestIdentifier)
}

async function flushPendingTerminalReply(websiteTabConnections: WebsiteTabConnections, id: UniqueRequestIdentifier): Promise<'delivered' | 'notDelivered' | 'timeout'> {
	const identifier = getUniqueRequestIdentifierString(id)
	return await runTerminalReplyDeliverySerially(terminalReplyDeliveryScope, identifier, async () => {
		// Another delivery may have finished or a newer reply may have been saved while this one waited for its turn.
		const saved = await getSavedTerminalReply(id)
		if (saved === undefined) return 'notDelivered'
		const hasProducer = () => terminalReplyProductions.has(identifier) || terminalReplyReservations.has(identifier)
		if (completedTerminalReplies.get(identifier) === saved.generation) {
			await removeDeliveredTerminalReply(id, saved.generation)
			if (!hasProducer()) completedTerminalReplies.delete(identifier)
			return 'notDelivered'
		}
		const delivery = await deliverDurableReply(websiteTabConnections, saved.reply)
		if (delivery === 'timeout') return 'timeout'
		if (delivery !== true) return 'notDelivered'
		await recordSuccessfulTerminalReplyDelivery(websiteTabConnections, saved, hasProducer())
		return 'delivered'
	})
}

export async function flushPendingTerminalRepliesForSocket(websiteTabConnections: WebsiteTabConnections, socket: WebsiteSocket) {
	const socketReplies = (await getPendingTerminalReplies()).filter(({ uniqueRequestIdentifier: { requestSocket } }) => requestSocket.tabId === socket.tabId && requestSocket.connectionName === socket.connectionName)
	// Wait for all receipts at once, so an unresponsive page costs one receipt timeout however many replies it has. Every delivery settles before the first failure is thrown.
	const deliveries = await Promise.allSettled(socketReplies.map(async (reply) => await flushPendingTerminalReply(websiteTabConnections, reply.uniqueRequestIdentifier)))
	const outcomes = deliveries.flatMap((delivery) => delivery.status === 'fulfilled' ? [delivery.value] : [])
	const failures: unknown[] = deliveries.flatMap((delivery) => delivery.status === 'rejected' ? [delivery.reason] : [])
	await surfaceFailures(failures, async (failure) => await reportLocalRecovery(failure, { source: 'pending_terminal_replies', code: 'pending_terminal_reply_flush_failed', message: 'A terminal reply could not be flushed and stays queued.' }))
	if (outcomes.includes('timeout')) throw new Error('Terminal reply receipt timed out.')
	return outcomes.filter((outcome) => outcome === 'delivered').length
}

export async function flushPendingTerminalRepliesForConnectedPortWithRetry(websiteTabConnections: WebsiteTabConnections, socket: WebsiteSocket, port: browser.runtime.Port) {
	const socketIdentifier = websiteSocketToString(socket)
	if (websiteTabConnections.get(socket.tabId)?.connections[socketIdentifier]?.port !== port) return 0
	const existingRetry = terminalReplyFlushRetries.get(socketIdentifier)
	if (existingRetry !== undefined && existingRetry.port !== port) {
		existingRetry.scheduler.reset()
		terminalReplyFlushRetries.delete(socketIdentifier)
	}
	try {
		const deliveredReplies = await flushPendingTerminalRepliesForSocket(websiteTabConnections, socket)
		const retry = terminalReplyFlushRetries.get(socketIdentifier)
		if (retry?.port === port) {
			retry.scheduler.reset()
			terminalReplyFlushRetries.delete(socketIdentifier)
		}
		return deliveredReplies
	} catch (error) {
		return await retrySocketFlush(websiteTabConnections, socket, port, error)
	}
}

async function retrySocketFlush(websiteTabConnections: WebsiteTabConnections, socket: WebsiteSocket, port: browser.runtime.Port, error: unknown) {
	const socketIdentifier = websiteSocketToString(socket)
	await reportLocalRecovery(error, {
		source: 'pending_terminal_replies',
		code: 'pending_terminal_reply_socket_flush_failed',
		message: 'Retrying terminal reply delivery while the website connection remains active.',
	})
	if (websiteTabConnections.get(socket.tabId)?.connections[socketIdentifier]?.port !== port) return 0
	let retry = terminalReplyFlushRetries.get(socketIdentifier)
	if (retry === undefined || retry.port !== port) {
		retry?.scheduler.reset()
		retry = { port, scheduler: createBackoffRetryScheduler(50) }
		terminalReplyFlushRetries.set(socketIdentifier, retry)
	}
	const scheduledRetry = retry
	retry.scheduler.schedule(() => {
		if (terminalReplyFlushRetries.get(socketIdentifier) !== scheduledRetry) return
		const currentPort = websiteTabConnections.get(socket.tabId)?.connections[socketIdentifier]?.port
		if (currentPort !== port) {
			scheduledRetry.scheduler.reset()
			terminalReplyFlushRetries.delete(socketIdentifier)
			return
		}
		void flushPendingTerminalRepliesForConnectedPortWithRetry(websiteTabConnections, socket, port)
	})
	return 0
}
