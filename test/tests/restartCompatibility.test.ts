import * as assert from 'node:assert'
import { test } from 'bun:test'
import { replaceProperty } from '../harness/globals.js'
import { createMockPort } from '../harness/browserMock.js'
import { createPerTestBrowserMockInstaller } from '../harness/perTest.js'
import { installManualTimers } from '../harness/timers.js'
import { waitFor } from '../harness/async.js'
import { requireDefined, readProperty } from '../harness/assertions.js'
import { INTERCEPTOR_BRIDGE_RECEIPT } from '../../app/shared/ts/bridgeWireProtocol.js'
import { TransactionConfirmation } from '../../app/ts/types/interceptor-messages.js'
import { PendingRequestInstanceId } from '../../app/ts/types/accessRequest.js'
import { getPendingTerminalReplies } from '../../app/ts/background/pendingTerminalReplies.js'
import { attemptQueuedTerminalReplyDelivery, flushPendingTerminalRepliesForSocket, queueTerminalReplyAndAttemptDelivery } from '../../app/ts/background/terminalReplyDelivery.js'
import { websiteSocketToString } from '../../app/ts/background/backgroundUtils.js'
import { recoverAcknowledgedRequest } from '../../app/ts/background/dialogRecovery.js'
import { runWithActiveBridgeRequest } from '../../app/ts/background/activeBridgeRequests.js'
import { withSilencedConsole } from './consoleSilence.js'

const installBrowserMock = createPerTestBrowserMockInstaller()
const socket = { tabId: 7, connectionName: 2n }
const uniqueRequestIdentifier = { requestId: 12, requestSocket: socket }
const connections = (port: browser.runtime.Port, supportsDeliveryReceipts = false) => new Map([[socket.tabId, { connections: {
	[websiteSocketToString(socket)]: { port, socket, websiteOrigin: 'test', approved: true, wantsToConnect: false, supportsDeliveryReceipts },
} }]])

test('a disconnected filter reply survives until a replacement listener acknowledges the exact handoff', async () => {
	installBrowserMock()
	const first = createMockPort()
	const reply = { type: 'result' as const, method: 'eth_getFilterChanges' as const, result: [], uniqueRequestIdentifier }
	const delivery = queueTerminalReplyAndAttemptDelivery(connections(first.port, true), reply)
	await waitFor(() => first.postedMessages.length === 1)
	first.disconnectFromOtherEnd()
	assert.equal(await delivery, false)
	assert.equal((await getPendingTerminalReplies()).length, 1)
	const second = createMockPort()
	const flush = flushPendingTerminalRepliesForSocket(connections(second.port, true), socket)
	await waitFor(() => second.postedMessages.length === 1)
	const deliveryId = requireDefined(readProperty(second.postedMessages[0], 'deliveryId'), 'delivery id')
	second.receiveMessage({ type: INTERCEPTOR_BRIDGE_RECEIPT, deliveryId: 'stale' })
	assert.equal((await getPendingTerminalReplies()).length, 1)
	second.receiveMessage({ type: INTERCEPTOR_BRIDGE_RECEIPT, deliveryId })
	assert.equal(await flush, 1)
	assert.deepEqual(await getPendingTerminalReplies(), [])
})

test.each(['flush', 'production'] as const)('a receipt for an older reply delivered by a %s does not remove the newer reply that replaced it', async (olderDelivery) => {
	installBrowserMock()
	const page = createMockPort()
	const live = connections(page.port, true)
	const older = { type: 'result' as const, method: 'eth_getFilterChanges' as const, result: [], uniqueRequestIdentifier }
	const newer = { type: 'result' as const, method: 'eth_chainId' as const, result: 1n, uniqueRequestIdentifier }
	const acknowledge = (index: number) => page.receiveMessage({ type: INTERCEPTOR_BRIDGE_RECEIPT, deliveryId: requireDefined(readProperty(page.postedMessages[index], 'deliveryId'), 'delivery id') })
	if (olderDelivery === 'flush') await queueTerminalReplyAndAttemptDelivery(new Map(), older)
	const olderDelivered = olderDelivery === 'flush' ? flushPendingTerminalRepliesForSocket(live, socket) : queueTerminalReplyAndAttemptDelivery(live, older)
	await waitFor(() => page.postedMessages.length === 1)

	const newerDelivered = queueTerminalReplyAndAttemptDelivery(live, newer)
	await waitFor(async () => (await getPendingTerminalReplies())[0]?.method === 'eth_chainId')
	acknowledge(0)
	await olderDelivered
	assert.deepEqual((await getPendingTerminalReplies()).map(({ method }) => method), ['eth_chainId'])

	await waitFor(() => page.postedMessages.length === 2)
	assert.equal(readProperty(page.postedMessages[1], 'method'), 'eth_chainId')
	acknowledge(1)
	assert.equal(await newerDelivered, true)
	assert.deepEqual(await getPendingTerminalReplies(), [])
})

test('an acknowledged request without a durable owner gets an explicit interruption instead of a replay', async () => {
	installBrowserMock()
	const page = createMockPort()
	await withSilencedConsole(async () => await recoverAcknowledgedRequest(connections(page.port), uniqueRequestIdentifier, 'eth_sendTransaction'))
	assert.equal(page.postedMessages.length, 1)
	assert.equal(readProperty(page.postedMessages[0], 'requestId'), 12)
	assert.equal(readProperty(readProperty(page.postedMessages[0], 'error'), 'code'), -32603)
})

test('a reconnect probe does not report an interruption when the flush of the same reconnect delivers the saved reply', async () => {
	installBrowserMock()
	const page = createMockPort()
	const live = connections(page.port, true)
	await queueTerminalReplyAndAttemptDelivery(new Map(), { type: 'result', method: 'eth_chainId', result: 1n, uniqueRequestIdentifier })
	const connectionReady = Promise.withResolvers<void>()
	const probe = recoverAcknowledgedRequest(live, uniqueRequestIdentifier, 'eth_chainId', connectionReady.promise)
	const flush = flushPendingTerminalRepliesForSocket(live, socket)
	await waitFor(() => page.postedMessages.length === 1)
	page.receiveMessage({ type: INTERCEPTOR_BRIDGE_RECEIPT, deliveryId: readProperty(page.postedMessages[0], 'deliveryId') })
	assert.equal(await flush, 1)
	assert.deepEqual(await getPendingTerminalReplies(), [])
	connectionReady.resolve()
	await probe
	assert.deepEqual(page.postedMessages.map((message) => readProperty(message, 'error')), [undefined])
})

// Frozen wire examples from before f817bd770 (instance ids) and 98db50ca7 (reviewed confirmation). Do not regenerate them from the current serializer.
test('legacy pending ids remain readable, while an old popup cannot accept an unreviewed result', () => {
	assert.equal(PendingRequestInstanceId.parse(undefined), 'legacy')
	const legacy = { method: 'popup_confirmDialog', data: {
		action: 'accept', uniqueRequestIdentifier: { requestId: 12, requestSocket: { tabId: 7, connectionName: '0x2' } },
	} }
	assert.equal(TransactionConfirmation.safeParse(legacy).success, false)
	assert.equal(TransactionConfirmation.safeParse({ ...legacy, data: { ...legacy.data, action: 'reject' } }).success, true)
	assert.equal(TransactionConfirmation.safeParse({ ...legacy, data: { ...legacy.data, forceSend: false, reviewedResultId: 'review' } }).success, true)
})

test('same-worker recovery waits for an active handler but reports a lost reply once it has finished', async () => {
	installBrowserMock()
	const page = createMockPort()
	const probe = async () => await recoverAcknowledgedRequest(connections(page.port), uniqueRequestIdentifier, 'eth_blockNumber')
	await runWithActiveBridgeRequest(uniqueRequestIdentifier, probe)
	assert.equal(page.postedMessages.length, 0)
	await withSilencedConsole(probe)
	assert.equal(page.postedMessages.length, 1)
})

test('a missed receipt retries on the same live port and stops after acknowledgement', async () => {
	installBrowserMock()
	const page = createMockPort()
	const timers = installManualTimers()
	try {
		await withSilencedConsole(async () => {
			const delivery = queueTerminalReplyAndAttemptDelivery(connections(page.port, true), { type: 'result', method: 'eth_getFilterChanges', result: [], uniqueRequestIdentifier })
			await waitFor(() => page.postedMessages.length === 1)
			timers.runPending()
			await delivery
			assert.equal((await getPendingTerminalReplies()).length, 1)
			timers.runPending()
			await waitFor(() => page.postedMessages.length === 2)
			page.receiveMessage({ type: INTERCEPTOR_BRIDGE_RECEIPT, deliveryId: readProperty(page.postedMessages[1], 'deliveryId') })
			await waitFor(async () => (await getPendingTerminalReplies()).length === 0)
			assert.equal(timers.pendingCount(), 0)
		})
	} finally {
		timers.restore()
	}
})

test('a reconnect flush winning the MV2 delivery race sends the initial syncing notification once', async () => {
	const mock = installBrowserMock({ manifestVersion: 2 })
	const { createEthereumSubscription } = await import('../../app/ts/simulation/services/EthereumSubscriptionService.js')
	const { saveSubscriptionChangeWithReply } = await import('../../app/ts/background/subscriptionReplies.js')
	await createEthereumSubscription({ method: 'eth_subscribe', params: ['syncing'] }, socket, saveSubscriptionChangeWithReply((result: string) => ({ type: 'result' as const, method: 'eth_subscribe' as const, result, uniqueRequestIdentifier })))
	const page = createMockPort()
	const live = connections(page.port)
	const disconnected: typeof live = new Map()
	mock.handlers.tabMessage = async () => {
		for (const [tabId, connection] of live) disconnected.set(tabId, connection)
		await flushPendingTerminalRepliesForSocket(disconnected, socket)
	}
	await attemptQueuedTerminalReplyDelivery(disconnected, uniqueRequestIdentifier)
	assert.deepEqual(page.postedMessages.map((item) => readProperty(item, 'method')), ['eth_subscribe', 'syncing'])
})

test.each(['production', 'flush'] as const)('a %s whose outbox cleanup fails still sends the initial syncing notification once', async (path) => {
	installBrowserMock()
	const { createEthereumSubscription } = await import('../../app/ts/simulation/services/EthereumSubscriptionService.js')
	const { saveSubscriptionChangeWithReply } = await import('../../app/ts/background/subscriptionReplies.js')
	const identifier = { ...uniqueRequestIdentifier, requestId: path === 'production' ? 20 : 21 }
	await createEthereumSubscription({ method: 'eth_subscribe', params: ['syncing'] }, socket, saveSubscriptionChangeWithReply((result: string) => ({ type: 'result' as const, method: 'eth_subscribe' as const, result, uniqueRequestIdentifier: identifier })))
	const page = createMockPort()
	const live = connections(page.port)
	const deliver = async () => path === 'production' ? await attemptQueuedTerminalReplyDelivery(live, identifier) : await flushPendingTerminalRepliesForSocket(live, socket)
	const restoreSet = replaceProperty(browser.storage.local, 'set', async () => { throw new Error('Outbox cleanup unavailable') })
	try {
		await withSilencedConsole(async () => await assert.rejects(deliver(), /Outbox cleanup unavailable/))
	} finally {
		restoreSet()
	}
	assert.equal((await getPendingTerminalReplies()).length, 1)

	await deliver()
	assert.deepEqual(await getPendingTerminalReplies(), [])
	assert.deepEqual(page.postedMessages.map((item) => readProperty(item, 'method')), ['eth_subscribe', 'syncing'])
})

test('an unresponsive page costs one receipt timeout and does not hold back replies to other pages', async () => {
	installBrowserMock()
	const silent = createMockPort()
	const healthy = createMockPort()
	const healthySocket = { tabId: 8, connectionName: 3n }
	const live = connections(silent.port, true)
	live.set(healthySocket.tabId, { connections: {
		[websiteSocketToString(healthySocket)]: { port: healthy.port, socket: healthySocket, websiteOrigin: 'healthy', approved: true, wantsToConnect: false },
	} })
	const reply = (requestId: number, requestSocket: typeof socket) => ({ type: 'result' as const, method: 'eth_getFilterChanges' as const, result: [], uniqueRequestIdentifier: { requestId, requestSocket } })
	for (const requestId of [1, 2, 3]) await queueTerminalReplyAndAttemptDelivery(new Map(), reply(requestId, socket))
	const receiptTimers = installManualTimers({ onlyDelayMs: 2000 })
	try {
		const flush = flushPendingTerminalRepliesForSocket(live, socket)
		await waitFor(() => silent.postedMessages.length === 3)
		assert.equal(receiptTimers.pendingCount(), 3)

		assert.equal(await queueTerminalReplyAndAttemptDelivery(live, reply(4, healthySocket)), true)
		assert.equal(healthy.postedMessages.length, 1)
		assert.equal(receiptTimers.pendingCount(), 3, 'the other page must be answered before any receipt times out')

		receiptTimers.runPending()
		await assert.rejects(flush, /receipt timed out/)
		assert.equal(receiptTimers.pendingCount(), 0)
		assert.deepEqual((await getPendingTerminalReplies()).map((pending) => pending.uniqueRequestIdentifier.requestId), [1, 2, 3])
	} finally {
		receiptTimers.restore()
	}
})
