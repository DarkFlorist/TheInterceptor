import type { InterceptedRequestForward } from '../types/interceptor-messages.js'
import type { WebsiteTabConnections } from '../types/user-interface-types.js'
import { reportLocalRecovery, surfaceFailures } from '../utils/errors.js'
import { getUniqueRequestIdentifierString, type UniqueRequestIdentifier, type WebsiteSocket } from '../utils/requests.js'
import { createScopedKeyedSerialExecutor } from '../utils/semaphore.js'
import { websiteSocketToString } from './backgroundUtils.js'
import { sendInitialSubscriptionMessages } from '../simulation/services/EthereumSubscriptionService.js'
import { deliverDurableReply } from './messageSending.js'
import { attemptDeliveryAfterManifestV2Reconnect } from './manifestV2Reconnect.js'
import type { PendingRequestInstance } from '../types/accessRequest.js'
import { finishPendingConfirmation } from './confirmationReplies.js'
import { getEthereumSubscriptionsAndFilters } from './storageVariables.js'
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

async function finishPreviouslyDeliveredTerminalReply(id: UniqueRequestIdentifier, savedGeneration: number | undefined) {
	const identifier = getUniqueRequestIdentifierString(id)
	const completedGeneration = completedTerminalReplies.get(identifier)
	if (completedGeneration === undefined || (savedGeneration !== undefined && savedGeneration !== completedGeneration)) return false
	await removeDeliveredTerminalReply(id, completedGeneration)
	completedTerminalReplies.delete(identifier)
	return true
}

async function recordSuccessfulTerminalReplyDelivery(id: UniqueRequestIdentifier, generation: number, keepCompletionMarker: boolean) {
	const identifier = getUniqueRequestIdentifierString(id)
	completedTerminalReplies.set(identifier, generation)
	await removeDeliveredTerminalReply(id, generation)
	if (!keepCompletionMarker) completedTerminalReplies.delete(identifier)
}

export async function queueTerminalReply(message: InterceptedRequestForward, instance?: PendingRequestInstance) {
	const identifier = getUniqueRequestIdentifierString(message.uniqueRequestIdentifier)
	terminalReplyReservations.add(identifier)
	try {
		// Queueing only touches storage and must not wait for a delivery in progress. The reservation above makes such a delivery leave its completion marker for this producer.
		if (instance === undefined) {
			await appendPendingTerminalReply(message)
			return message
		}
		const queued = await finishPendingConfirmation(instance, message)
		if (queued === undefined) terminalReplyReservations.delete(identifier)
		return queued
	} catch (error) {
		terminalReplyReservations.delete(identifier)
		throw error
	}
}

export async function attemptQueuedTerminalReplyDelivery(websiteTabConnections: WebsiteTabConnections, message: InterceptedRequestForward) {
	const identifier = getUniqueRequestIdentifierString(message.uniqueRequestIdentifier)
	const generation = getTerminalReplyGeneration(message.uniqueRequestIdentifier)
	const existingProduction = terminalReplyProductions.get(identifier)
	if (existingProduction?.generation === generation) return await existingProduction.delivery
	const delivery = (async () => {
		const deliver = async () => await runTerminalReplyDeliverySerially(terminalReplyDeliveryScope, identifier, async () => {
			// A winning socket flush already sent the subscription's initial messages. Only a fresh delivery should run the producer's follow-up.
			const saved = await getSavedTerminalReply(message.uniqueRequestIdentifier)
			if (await finishPreviouslyDeliveredTerminalReply(message.uniqueRequestIdentifier, saved?.generation)) return message.type === 'result' && message.method === 'eth_subscribe' ? undefined : true
			// A subscription commit goes straight to storage. A connecting port may already have flushed it and sent its initial notifications.
			if (saved === undefined) return undefined
			const outcome = await deliverDurableReply(websiteTabConnections, saved.reply)
			if (outcome === 'timeout') {
				const socket = message.uniqueRequestIdentifier.requestSocket
				const port = websiteTabConnections.get(socket.tabId)?.connections[websiteSocketToString(socket)]?.port
				if (port !== undefined) await retrySocketFlush(websiteTabConnections, socket, port, new Error('Terminal reply receipt timed out.'))
				return undefined
			}
			if (outcome === true) await recordSuccessfulTerminalReplyDelivery(message.uniqueRequestIdentifier, saved.generation, false)
			return outcome
		})
		return await attemptDeliveryAfterManifestV2Reconnect(websiteTabConnections, message, deliver)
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
	return await attemptQueuedTerminalReplyDelivery(websiteTabConnections, message)
}

async function flushPendingTerminalReply(websiteTabConnections: WebsiteTabConnections, socket: WebsiteSocket, id: UniqueRequestIdentifier): Promise<'delivered' | 'notDelivered' | 'timeout'> {
	const identifier = getUniqueRequestIdentifierString(id)
	return await runTerminalReplyDeliverySerially(terminalReplyDeliveryScope, identifier, async () => {
		// Another delivery may have finished or a newer reply may have been saved while this one waited for its turn.
		const saved = await getSavedTerminalReply(id)
		if (saved === undefined) return 'notDelivered'
		const { reply, generation } = saved
		const hasProducer = () => terminalReplyProductions.has(identifier) || terminalReplyReservations.has(identifier)
		if (completedTerminalReplies.get(identifier) === generation) {
			await removeDeliveredTerminalReply(id, generation)
			if (!hasProducer()) completedTerminalReplies.delete(identifier)
			return 'notDelivered'
		}
		const delivery = await deliverDurableReply(websiteTabConnections, reply)
		if (delivery === 'timeout') return 'timeout'
		if (delivery !== true) return 'notDelivered'
		await recordSuccessfulTerminalReplyDelivery(id, generation, hasProducer())
		if (reply.type === 'result' && reply.method === 'eth_subscribe' && 'result' in reply && typeof reply.result === 'string') {
			const subscriptionId = reply.result
			const subscriptions = await getEthereumSubscriptionsAndFilters()
			const subscription = subscriptions.find((item) => item.subscriptionOrFilterId === subscriptionId && websiteSocketToString(item.subscriptionCreatorSocket) === websiteSocketToString(socket))
			if (subscription !== undefined && subscription.type !== 'eth_newFilter') sendInitialSubscriptionMessages(websiteTabConnections, subscription)
		}
		return 'delivered'
	})
}

export async function flushPendingTerminalRepliesForSocket(websiteTabConnections: WebsiteTabConnections, socket: WebsiteSocket) {
	const socketReplies = (await getPendingTerminalReplies()).filter(({ uniqueRequestIdentifier: { requestSocket } }) => requestSocket.tabId === socket.tabId && requestSocket.connectionName === socket.connectionName)
	// Wait for all receipts at once, so an unresponsive page costs one receipt timeout however many replies it has. Every delivery settles before the first failure is thrown.
	const deliveries = await Promise.allSettled(socketReplies.map(async (reply) => await flushPendingTerminalReply(websiteTabConnections, socket, reply.uniqueRequestIdentifier)))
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
