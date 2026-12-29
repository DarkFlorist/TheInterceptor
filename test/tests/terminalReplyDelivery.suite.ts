import { waitFor } from '../harness/async.js'
import { replaceGlobal } from '../harness/globals.js'
import * as assert from 'assert'
import { spyOn, test } from 'bun:test'
import { getLatestUnexpectedError } from '../../app/ts/background/errorDiagnosticsStorage.js'
import { addressString } from '../../app/ts/utils/bigint.js'
import { METAMASK_ERROR_USER_REJECTED_REQUEST } from '../../app/ts/utils/constants.js'
import { UpdateConfirmTransactionDialogPendingTransactions } from '../../app/ts/types/interceptor-messages.js'
import { activeAddress, browserMock, bytes32String, createAcceptConfirmation, createDisconnectedPort, createRecordingPort, createGnosisSafeAddressBookEntry, createGnosisSafeTx, EIP712Message, fakeRpcNetwork, fakeGnosisSafeContract, getGnosisSafeTxHash, isRecord, modules, pendingTransaction, privateKeyToAccount, recipientAddress, gnosisSafeTestOwnerAccount, gnosisSafeTestOwnerAddress, gnosisSafeTxToTypedDataJson, signedTransaction, simulator, uniqueRequestIdentifier, waitForPendingTransactionsToClear, withSilencedConsole, withSimulatedTransactionResult } from './confirmTransactionTestHarness.js'
import * as retrySchedulers from '../../app/ts/utils/retryScheduler.js'

async function withControlledRecoveryRetries(run: (fireNext: () => Promise<number>) => Promise<void>) {
	const scheduled: { retry: () => void, timer: ReturnType<typeof setTimeout>, delayMs: number }[] = []
	const createScheduler = retrySchedulers.createBackoffRetryScheduler
	const schedulerSpy = spyOn(retrySchedulers, 'createBackoffRetryScheduler').mockImplementation((initialDelayMs) => createScheduler(initialDelayMs, (retry, delayMs) => {
		const timer = setTimeout(() => undefined, 60_000)
		scheduled.push({ retry, timer, delayMs })
		return timer
	}))
	try {
		await withSilencedConsole(async () => await run(async () => {
			const next = scheduled.shift()
			assert.ok(next, 'Expected a scheduled recovery retry')
			clearTimeout(next.timer)
			next.retry()
			await new Promise((resolve) => setTimeout(resolve, 0))
			return next.delayMs
		}))
	} finally {
		schedulerSpy.mockRestore()
		for (const retry of scheduled) clearTimeout(retry.timer)
		browserMock.setStorageGetHandler(undefined)
	}
}

test('connected reply recovery backs off and stops after a successful manual flush', async () => {
	const socket = uniqueRequestIdentifier.requestSocket
	const socketKey = modules.websiteSocketToString(socket)
	const port = createRecordingPort([])
	const connections = new Map([[socket.tabId, { connections: {
		[socketKey]: { port, socket, websiteOrigin: 'https://example.com', approved: true, wantsToConnect: true },
	} }]])
	let reads = 0
	let fail = true
	await withControlledRecoveryRetries(async (fireNext) => {
		browserMock.setStorageGetHandler(async (keys, readStoredItems) => {
			if (Array.isArray(keys) && keys.includes('pendingTerminalReplies')) {
				reads += 1
				if (fail) throw new Error('persistent outbox read failure')
			}
			return readStoredItems()
		})
		await modules.flushPendingTerminalRepliesForConnectedPortWithRetry(connections, socket, port)
		assert.equal(await fireNext(), 50)
		assert.equal(await fireNext(), 100)
		assert.equal(await fireNext(), 200)
		assert.equal(reads, 4)
		fail = false
		await modules.flushPendingTerminalRepliesForConnectedPortWithRetry(connections, socket, port)
		assert.equal(reads, 5)
		assert.equal(await fireNext(), 400)
		assert.equal(reads, 5, 'A cancelled retry must not repeat storage work')
	})
})

test('stale port recovery does not cancel retries belonging to its replacement', async () => {
	const socket = uniqueRequestIdentifier.requestSocket
	const socketKey = modules.websiteSocketToString(socket)
	const port = createRecordingPort([])
	const replacement = createRecordingPort([])
	const connection = { port, socket, websiteOrigin: 'https://example.com', approved: true, wantsToConnect: true }
	const connections = new Map([[socket.tabId, { connections: { [socketKey]: connection } }]])
	let reads = 0
	await withControlledRecoveryRetries(async (fireNext) => {
		browserMock.setStorageGetHandler(async (keys, readStoredItems) => {
			if (Array.isArray(keys) && keys.includes('pendingTerminalReplies')) {
				reads += 1
				throw new Error('persistent outbox read failure')
			}
			return readStoredItems()
		})
		await modules.flushPendingTerminalRepliesForConnectedPortWithRetry(connections, socket, port)
		connection.port = replacement
		await modules.flushPendingTerminalRepliesForConnectedPortWithRetry(connections, socket, replacement)
		await modules.flushPendingTerminalRepliesForConnectedPortWithRetry(connections, socket, port)
		assert.equal(reads, 2)
		assert.equal(await fireNext(), 50)
		assert.equal(reads, 2, 'The old port timer must be cancelled')
		assert.equal(await fireNext(), 50)
		assert.equal(reads, 3, 'The replacement must retain its recovery timer')
		connections.clear()
		assert.equal(await fireNext(), 100)
		assert.equal(reads, 3, 'Disconnected sockets must stop retrying')
	})
})

test('popup-close rejection backs off persistent storage failures and delivers once after recovery', async () => {
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [{ ...pendingTransaction, simulationMode: false, approvalStatus: { status: 'WaitingForUser' } }] })
	const postedMessages: unknown[] = []
	const socket = uniqueRequestIdentifier.requestSocket
	const socketKey = modules.websiteSocketToString(socket)
	const port = createRecordingPort(postedMessages)
	const connections = new Map([[socket.tabId, { connections: {
		[socketKey]: { port, socket, websiteOrigin: 'https://example.com', approved: true, wantsToConnect: true },
	} }]])
	let reads = 0
	let fail = true
	await withControlledRecoveryRetries(async (fireNext) => {
		browserMock.setStorageGetHandler(async (keys, readStoredItems) => {
			if (Array.isArray(keys) && keys.includes('pendingTerminalReplies')) {
				reads += 1
				if (fail) throw new Error('persistent outbox read failure')
			}
			return readStoredItems()
		})
		await modules.onCloseWindowOrTab({ type: 'popup', id: 1 }, simulator.ethereum, simulator.tokenPriceService, connections)
		assert.equal(await fireNext(), 50)
		assert.equal(await fireNext(), 100)
		assert.equal(await fireNext(), 200)
		assert.equal(reads, 4)
		assert.equal(postedMessages.length, 0)
		fail = false
		assert.equal(await fireNext(), 400)
		assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [])
		assert.deepEqual(await modules.getPendingTerminalReplies(), [])
		assert.equal(postedMessages.length, 1)
	})
})

test('failed signer delivery keeps the request and replaces the waiting spinner with a wallet-neutral error', async () => {
	await browser.storage.local.set({ simulationMode: false })
	const disconnectedPort = createDisconnectedPort()
	const socketKey = modules.websiteSocketToString(uniqueRequestIdentifier.requestSocket)
	const connectionCases = [
		{ connections: new Map(), expectedPostAttempts: 0 },
		{ connections: new Map([[uniqueRequestIdentifier.requestSocket.tabId, { connections: {
			[socketKey]: {
				port: disconnectedPort.port,
				socket: uniqueRequestIdentifier.requestSocket,
				websiteOrigin: 'https://example.com',
				approved: true,
				wantsToConnect: true,
			},
		} }]]), expectedPostAttempts: 1 },
	]

	for (const connectionCase of connectionCases) {
		browserMock.sentMessages.length = 0
		await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [{
			...withSimulatedTransactionResult(pendingTransaction),
			simulationMode: false,
			approvalStatus: { status: 'WaitingForUser' },
		}] })

		const delivered = await modules.resolvePendingTransactionOrMessage(simulator.ethereum, simulator.tokenPriceService, connectionCase.connections, await createAcceptConfirmation())
		const retainedRequests = await modules.getPendingTransactionsAndMessages()
		const retainedRequest = retainedRequests[0]

		assert.equal(delivered, false)
		assert.equal(retainedRequests.length, 1)
		assert.equal(retainedRequest?.approvalStatus.status, 'SignerError')
		if (retainedRequest?.approvalStatus.status !== 'SignerError') throw new Error('missing signer delivery error')
		assert.match(retainedRequest.approvalStatus.message, /request reached your wallet/)
		const pendingUpdates = browserMock.sentMessages.filter((message) => message.method === 'popup_update_confirm_transaction_dialog_pending_transactions')
		assert.equal(pendingUpdates.length, 2)
		const finalUpdateData = pendingUpdates.at(-1)?.data
		if (!isRecord(finalUpdateData) || !Array.isArray(finalUpdateData.pendingTransactionAndSignableMessages)) throw new Error('missing final pending transaction popup update')
		const finalUpdatedRequest = finalUpdateData.pendingTransactionAndSignableMessages[0]
		if (!isRecord(finalUpdatedRequest) || !isRecord(finalUpdatedRequest.approvalStatus)) throw new Error('missing approval status in final popup update')
		assert.equal(finalUpdatedRequest.approvalStatus.status, 'SignerError')
		assert.equal(disconnectedPort.getPostAttempts(), connectionCase.expectedPostAttempts)
	}
})

test('reject and result replies remain durable after their pending request is removed', async () => {
	delete browserMock.storageState.pendingTerminalReplies
	const postedMessages: unknown[] = []
	const socket = uniqueRequestIdentifier.requestSocket
	const socketKey = modules.websiteSocketToString(socket)
	const disconnectedConnections = new Map()
	const terminalReplies = [
		{
			name: 'reject',
			confirmation: { method: 'popup_confirmDialog' as const, data: { action: 'reject' as const, errorString: undefined, uniqueRequestIdentifier } },
			transaction: pendingTransaction,
		},
		{
			name: 'result',
			confirmation: { method: 'popup_confirmDialog' as const, data: { action: 'signerIncluded' as const, signerReply: modules.EthereumBytes32.serialize(signedTransaction.hash), uniqueRequestIdentifier } },
			transaction: { ...pendingTransaction, simulationMode: false as const, approvalStatus: { status: 'WaitingForSigner' as const } },
		},
	]

	for (const terminalReply of terminalReplies) {
		await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [terminalReply.transaction] })
		assert.equal(await modules.resolvePendingTransactionOrMessage(simulator.ethereum, simulator.tokenPriceService, disconnectedConnections, terminalReply.confirmation), false, terminalReply.name)
		assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [], terminalReply.name)
		assert.equal((await modules.getPendingTerminalReplies()).length, 1, terminalReply.name)

		const websiteTabConnections = new Map([[socket.tabId, { connections: {
			[socketKey]: {
				port: createRecordingPort(postedMessages),
				socket,
				websiteOrigin: 'https://example.com',
				approved: true,
				wantsToConnect: true,
			},
		} }]])
		assert.equal(await modules.flushPendingTerminalRepliesForSocket(websiteTabConnections, socket), 1, terminalReply.name)
		assert.deepEqual(await modules.getPendingTerminalReplies(), [], terminalReply.name)
	}
	assert.equal(postedMessages.length, 2)
})

test('terminal replies are persisted atomically with removing the pending rejection or result request', async () => {
	const terminalReplies = [
		{
			name: 'reject',
			confirmation: { method: 'popup_confirmDialog' as const, data: { action: 'reject' as const, errorString: undefined, uniqueRequestIdentifier } },
			transaction: pendingTransaction,
		},
		{
			name: 'result',
			confirmation: { method: 'popup_confirmDialog' as const, data: { action: 'signerIncluded' as const, signerReply: modules.EthereumBytes32.serialize(signedTransaction.hash), uniqueRequestIdentifier } },
			transaction: { ...pendingTransaction, simulationMode: false as const, approvalStatus: { status: 'WaitingForSigner' as const } },
		},
	]

	try {
		for (const terminalReply of terminalReplies) {
			delete browserMock.storageState.pendingTerminalReplies
			await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [terminalReply.transaction] })
			let signalPersistenceStarted: (() => void) | undefined
			const persistenceStarted = new Promise<void>((resolve) => { signalPersistenceStarted = resolve })
			let releasePersistence: (() => void) | undefined
			const allowPersistence = new Promise<void>((resolve) => { releasePersistence = resolve })
			browserMock.setStorageSetHandler(async (items, writeStoredItems) => {
				if ('pendingTerminalReplies' in items) {
					const { pendingTransactionsAndMessages } = items
					assert.deepEqual(pendingTransactionsAndMessages, [])
					signalPersistenceStarted?.()
					await allowPersistence
				}
				writeStoredItems()
			})

			const resolution = modules.resolvePendingTransactionOrMessage(simulator.ethereum, simulator.tokenPriceService, new Map(), terminalReply.confirmation)
			await persistenceStarted
			assert.equal((await modules.getPendingTransactionsAndMessages()).length, 1, terminalReply.name)
			releasePersistence?.()
			assert.equal(await resolution, false, terminalReply.name)
			assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [], terminalReply.name)
			assert.equal((await modules.getPendingTerminalReplies()).length, 1, terminalReply.name)
		}
	} finally {
		browserMock.setStorageSetHandler(undefined)
	}
})

test('MV2 popup close rejects its captured requests without deleting a concurrently appended request', async () => {
	const postedMessages: unknown[] = []
	const replacementPort = createRecordingPort(postedMessages)
	const disconnectedPort = createDisconnectedPort()
	const socketKey = modules.websiteSocketToString(uniqueRequestIdentifier.requestSocket)
	const websiteTabConnections = new Map([[uniqueRequestIdentifier.requestSocket.tabId, { connections: {
		[socketKey]: {
			port: disconnectedPort.port,
			socket: uniqueRequestIdentifier.requestSocket,
			websiteOrigin: 'https://example.com',
			approved: true,
			wantsToConnect: true,
		},
	} }]])
	const secondCapturedRequest = {
		...pendingTransaction,
		simulationMode: false,
		approvalStatus: { status: 'WaitingForUser' },
		uniqueRequestIdentifier: { ...uniqueRequestIdentifier, requestId: 2 },
		transactionIdentifier: 2n,
	} as const
	const concurrentlyAppendedRequest = {
		...secondCapturedRequest,
		popupOrTabId: { type: 'popup' as const, id: 2 },
		uniqueRequestIdentifier: { ...uniqueRequestIdentifier, requestId: 3 },
		transactionIdentifier: 3n,
	}
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [{
		...pendingTransaction,
		simulationMode: false,
		approvalStatus: { status: 'WaitingForUser' },
	}, secondCapturedRequest] })
	let reconnectRequests = 0
	browserMock.setManifestVersion(2)
	browserMock.setTabMessageHandler(async () => {
		reconnectRequests += 1
		await modules.appendPendingTransactionOrMessage(concurrentlyAppendedRequest)
		websiteTabConnections.set(uniqueRequestIdentifier.requestSocket.tabId, { connections: {
			[socketKey]: {
				port: replacementPort,
				socket: uniqueRequestIdentifier.requestSocket,
				websiteOrigin: 'https://example.com',
				approved: true,
				wantsToConnect: true,
			},
		} })
		await modules.flushPendingTerminalRepliesForSocket(websiteTabConnections, uniqueRequestIdentifier.requestSocket)
		return { reconnected: true }
	})

	try {
		await modules.onCloseWindowOrTab({ type: 'popup', id: 1 }, simulator.ethereum, simulator.tokenPriceService, websiteTabConnections)
	} finally {
		browserMock.setManifestVersion(3)
		browserMock.setTabMessageHandler(undefined)
	}

	const remainingRequests = await modules.getPendingTransactionsAndMessages()
	assert.deepEqual(remainingRequests.map((request) => request.uniqueRequestIdentifier.requestId), [3])
	assert.deepEqual(await modules.getPendingTerminalReplies(), [])
	assert.equal(disconnectedPort.getPostAttempts(), 1)
	assert.equal(reconnectRequests, 1)
	assert.equal(postedMessages.length, 2)
	for (const [index, rejection] of postedMessages.entries()) {
		if (!isRecord(rejection) || !isRecord(rejection.error)) throw new Error('missing dapp rejection after popup close')
		assert.equal(rejection.requestId, index + 1)
		assert.equal(rejection.method, 'eth_sendTransaction')
		assert.equal(rejection.error.code, 4001)
		assert.equal(rejection.error.message, 'User denied transaction signature')
	}
})

test('popup close keeps the pending request when durable rejection enqueue fails', async () => {
	delete browserMock.storageState.pendingTerminalReplies
	const postedMessages: unknown[] = []
	const socket = uniqueRequestIdentifier.requestSocket
	const socketKey = modules.websiteSocketToString(socket)
	const websiteTabConnections = new Map([[socket.tabId, { connections: {
		[socketKey]: {
			port: createRecordingPort(postedMessages),
			socket,
			websiteOrigin: 'https://example.com',
			approved: true,
			wantsToConnect: true,
		},
	} }]])
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [{
		...pendingTransaction,
		simulationMode: false,
		approvalStatus: { status: 'WaitingForUser' },
	}] })
	let terminalReplyReadFailuresRemaining = 1
	browserMock.setStorageGetHandler(async (keys, readStoredItems) => {
		if (terminalReplyReadFailuresRemaining > 0 && Array.isArray(keys) && keys.includes('pendingTerminalReplies')) {
			terminalReplyReadFailuresRemaining -= 1
			throw new Error('storage temporarily unavailable')
		}
		return readStoredItems()
	})

	await withSilencedConsole(async () => await modules.onCloseWindowOrTab({ type: 'popup', id: 1 }, simulator.ethereum, simulator.tokenPriceService, websiteTabConnections))
	assert.equal((await modules.getPendingTransactionsAndMessages()).length, 1)
	assert.equal(postedMessages.length, 0)
	assert.equal(browserMock.storageState.pendingTerminalReplies, undefined)

	browserMock.setStorageGetHandler(undefined)
	await waitForPendingTransactionsToClear()
	assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [])
	assert.deepEqual(await modules.getPendingTerminalReplies(), [])
	assert.equal(postedMessages.length, 1)
	const rejection = postedMessages[0]
	if (!isRecord(rejection) || !isRecord(rejection.error)) throw new Error('missing popup-close rejection after storage recovery')
	assert.equal(rejection.error.code, 4001)
})

test('popup close retries outbox cleanup without reposting after direct delivery', async () => {
	delete browserMock.storageState.pendingTerminalReplies
	const postedMessages: unknown[] = []
	const socket = uniqueRequestIdentifier.requestSocket
	const socketKey = modules.websiteSocketToString(socket)
	let failNextTerminalReplyRead = false
	const recordingPort = createRecordingPort(postedMessages)
	const cleanupFailingPort: browser.runtime.Port = {
		...recordingPort,
		postMessage(message: unknown) {
			recordingPort.postMessage(message)
			failNextTerminalReplyRead = true
		},
	}
	const websiteTabConnections = new Map([[socket.tabId, { connections: {
		[socketKey]: {
			port: cleanupFailingPort,
			socket,
			websiteOrigin: 'https://example.com',
			approved: true,
			wantsToConnect: true,
		},
	} }]])
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [{
		...pendingTransaction,
		simulationMode: false,
		approvalStatus: { status: 'WaitingForUser' },
	}] })
	browserMock.setStorageGetHandler(async (keys, readStoredItems) => {
		if (failNextTerminalReplyRead && Array.isArray(keys) && keys.includes('pendingTerminalReplies')) {
			failNextTerminalReplyRead = false
			throw new Error('storage cleanup temporarily unavailable')
		}
		return readStoredItems()
	})

	await withSilencedConsole(async () => await modules.onCloseWindowOrTab({ type: 'popup', id: 1 }, simulator.ethereum, simulator.tokenPriceService, websiteTabConnections))
	assert.equal(postedMessages.length, 1)
	assert.equal((await modules.getPendingTransactionsAndMessages()).length, 0)
	assert.equal((await modules.getPendingTerminalReplies()).length, 1)

	await waitFor(async () => (await modules.getPendingTerminalReplies()).length === 0)
	assert.equal(postedMessages.length, 1)
	assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [])
	assert.deepEqual(await modules.getPendingTerminalReplies(), [])
	browserMock.setStorageGetHandler(undefined)
})

test('MV2 reconnect cleanup failure retries without reposting the rejection', async () => {
	delete browserMock.storageState.pendingTerminalReplies
	const postedMessages: unknown[] = []
	const socket = uniqueRequestIdentifier.requestSocket
	const socketKey = modules.websiteSocketToString(socket)
	const disconnectedPort = createDisconnectedPort()
	let failNextTerminalReplyRead = false
	const replacementRecordingPort = createRecordingPort(postedMessages)
	const replacementPort: browser.runtime.Port = {
		...replacementRecordingPort,
		postMessage(message: unknown) {
			replacementRecordingPort.postMessage(message)
			failNextTerminalReplyRead = true
		},
	}
	const websiteTabConnections = new Map([[socket.tabId, { connections: {
		[socketKey]: {
			port: disconnectedPort.port,
			socket,
			websiteOrigin: 'https://example.com',
			approved: true,
			wantsToConnect: true,
		},
	} }]])
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [{
		...pendingTransaction,
		simulationMode: false,
		approvalStatus: { status: 'WaitingForUser' },
	}] })
	browserMock.setManifestVersion(2)
	browserMock.setStorageGetHandler(async (keys, readStoredItems) => {
		if (failNextTerminalReplyRead && Array.isArray(keys) && keys.includes('pendingTerminalReplies')) {
			failNextTerminalReplyRead = false
			throw new Error('storage cleanup temporarily unavailable')
		}
		return readStoredItems()
	})
	browserMock.setTabMessageHandler(async () => {
		websiteTabConnections.set(socket.tabId, { connections: {
			[socketKey]: {
				port: replacementPort,
				socket,
				websiteOrigin: 'https://example.com',
				approved: true,
				wantsToConnect: true,
			},
		} })
		await modules.flushPendingTerminalRepliesForSocket(websiteTabConnections, socket)
		return { reconnected: true }
	})

	try {
		await withSilencedConsole(async () => await modules.onCloseWindowOrTab({ type: 'popup', id: 1 }, simulator.ethereum, simulator.tokenPriceService, websiteTabConnections))
		assert.equal(postedMessages.length, 1)
		assert.equal((await modules.getPendingTransactionsAndMessages()).length, 0)
		assert.equal((await modules.getPendingTerminalReplies()).length, 1)

		await waitFor(async () => (await modules.getPendingTerminalReplies()).length === 0)
		assert.equal(postedMessages.length, 1)
		assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [])
		assert.deepEqual(await modules.getPendingTerminalReplies(), [])
	} finally {
		browserMock.setManifestVersion(3)
		browserMock.setStorageGetHandler(undefined)
		browserMock.setTabMessageHandler(undefined)
	}
})

test('startup recovery rejects orphaned requests and preserves requests with live confirmation windows', async () => {
	delete browserMock.storageState.pendingTerminalReplies
	const postedMessages: unknown[] = []
	const socket = uniqueRequestIdentifier.requestSocket
	const socketKey = modules.websiteSocketToString(socket)
	const websiteTabConnections = new Map([[socket.tabId, { connections: {
		[socketKey]: {
			port: createRecordingPort(postedMessages),
			socket,
			websiteOrigin: 'https://example.com',
			approved: true,
			wantsToConnect: true,
		},
	} }]])
	const livePopupId = 2
	const livePendingTransaction = {
		...pendingTransaction,
		popupOrTabId: { type: 'popup' as const, id: livePopupId },
		uniqueRequestIdentifier: { ...uniqueRequestIdentifier, requestId: uniqueRequestIdentifier.requestId + 1 },
	}
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [pendingTransaction, livePendingTransaction] })
	browserMock.setLiveWindowIds([livePopupId])

	await modules.resolvePendingRequestsForMissingConfirmationWindows(simulator.ethereum, simulator.tokenPriceService, websiteTabConnections)
	const remainingTransactions = await modules.getPendingTransactionsAndMessages()
	assert.deepEqual(remainingTransactions.map((transaction) => transaction.uniqueRequestIdentifier.requestId), [livePendingTransaction.uniqueRequestIdentifier.requestId])
	assert.equal(postedMessages.length, 1)
	const rejection = postedMessages[0]
	if (!isRecord(rejection) || !isRecord(rejection.error)) throw new Error('missing startup orphan rejection')
	assert.equal(rejection.error.code, 4001)

	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [] })
	browserMock.setLiveWindowIds([])
})

test('startup recovery removes the unreachable rejection created for an orphaned request from a missing tab', async () => {
	delete browserMock.storageState.pendingTerminalReplies
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [pendingTransaction] })
	browserMock.setLiveTabIds([])
	browserMock.setLiveWindowIds([])

	await modules.resolvePendingRequestsForMissingConfirmationWindows(simulator.ethereum, simulator.tokenPriceService, new Map())
	assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [])
	assert.equal((await modules.getPendingTerminalReplies()).length, 1)

	assert.equal(await modules.prunePendingTerminalRepliesForMissingTabs(), 1)
	assert.deepEqual(await modules.getPendingTerminalReplies(), [])
})

test('popup-close rejection remains queued after reconnect timeout and flushes on the exact socket', async () => {
	const postedMessages: unknown[] = []
	const replacementPort = createRecordingPort(postedMessages)
	const disconnectedPort = createDisconnectedPort()
	const socket = uniqueRequestIdentifier.requestSocket
	const socketKey = modules.websiteSocketToString(socket)
	const websiteTabConnections = new Map([[socket.tabId, { connections: {
		[socketKey]: {
			port: disconnectedPort.port,
			socket,
			websiteOrigin: 'https://example.com',
			approved: true,
			wantsToConnect: true,
		},
	} }]])
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [{
		...pendingTransaction,
		simulationMode: false,
		approvalStatus: { status: 'WaitingForUser' },
	}] })
	browserMock.setManifestVersion(2)
	browserMock.setTabMessageHandler(async () => ({ reconnected: true }))

	try {
		await modules.onCloseWindowOrTab({ type: 'popup', id: 1 }, simulator.ethereum, simulator.tokenPriceService, websiteTabConnections)
		await new Promise((resolve) => setTimeout(resolve, 1_050))
		assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [])
		assert.equal((await modules.getPendingTerminalReplies()).length, 1)
		assert.deepEqual(postedMessages, [])

		websiteTabConnections.set(socket.tabId, { connections: {
			[socketKey]: {
				port: replacementPort,
				socket,
				websiteOrigin: 'https://example.com',
				approved: true,
				wantsToConnect: true,
			},
		} })
		assert.equal(await modules.flushPendingTerminalRepliesForSocket(websiteTabConnections, socket), 1)
		assert.deepEqual(await modules.getPendingTerminalReplies(), [])
		assert.equal(postedMessages.length, 1)
		const rejection = postedMessages[0]
		if (!isRecord(rejection) || !isRecord(rejection.error)) throw new Error('missing queued popup-close rejection')
		assert.equal(rejection.requestId, uniqueRequestIdentifier.requestId)
		assert.equal(rejection.error.code, 4001)
	} finally {
		browserMock.setManifestVersion(3)
		browserMock.setTabMessageHandler(undefined)
	}
})

test('same-request terminal reply producers coalesce into one delivery', async () => {
	const postedMessages: unknown[] = []
	const socket = uniqueRequestIdentifier.requestSocket
	const socketKey = modules.websiteSocketToString(socket)
	const websiteTabConnections = new Map([[socket.tabId, { connections: {
		[socketKey]: {
			port: createRecordingPort(postedMessages),
			socket,
			websiteOrigin: 'https://example.com',
			approved: true,
			wantsToConnect: true,
		},
	} }]])
	const terminalReply = {
		...pendingTransaction.originalRequestParameters,
		type: 'result' as const,
		error: { code: 4001, message: 'User denied transaction signature' },
		uniqueRequestIdentifier,
	}

	assert.deepEqual(await Promise.all([
		modules.queueTerminalReplyAndAttemptDelivery(websiteTabConnections, terminalReply),
		modules.queueTerminalReplyAndAttemptDelivery(websiteTabConnections, terminalReply),
	]), [true, true])
	assert.equal(postedMessages.length, 1)
	assert.deepEqual(await modules.getPendingTerminalReplies(), [])
})

test('socket flush overlapping terminal reply persistence delivers exactly once', async () => {
	const postedMessages: unknown[] = []
	const socket = uniqueRequestIdentifier.requestSocket
	const socketKey = modules.websiteSocketToString(socket)
	const websiteTabConnections = new Map<number, { connections: Record<string, {
		port: browser.runtime.Port,
		socket: typeof socket,
		websiteOrigin: string,
		approved: boolean,
		wantsToConnect: boolean,
	}> }>()
	const terminalReply = {
		...pendingTransaction.originalRequestParameters,
		type: 'result' as const,
		error: { code: 4001, message: 'User denied transaction signature' },
		uniqueRequestIdentifier,
	}

	const production = modules.queueTerminalReplyAndAttemptDelivery(websiteTabConnections, terminalReply)
	websiteTabConnections.set(socket.tabId, { connections: {
		[socketKey]: {
			port: createRecordingPort(postedMessages),
			socket,
			websiteOrigin: 'https://example.com',
			approved: true,
			wantsToConnect: true,
		},
	} })
	const flush = modules.flushPendingTerminalRepliesForSocket(websiteTabConnections, socket)
	await Promise.all([production, flush])

	assert.equal(postedMessages.length, 1)
	assert.deepEqual(await modules.getPendingTerminalReplies(), [])
})

test('socket flush during terminal reply queueing keeps the completion marker for the original delivery attempt', async () => {
	const postedMessages: unknown[] = []
	const socket = uniqueRequestIdentifier.requestSocket
	const socketKey = modules.websiteSocketToString(socket)
	const terminalReply = {
		...pendingTransaction.originalRequestParameters,
		type: 'result' as const,
		error: { code: 4001, message: 'User denied transaction signature' },
		uniqueRequestIdentifier,
	}
	const websiteTabConnections = new Map([[socket.tabId, { connections: {
		[socketKey]: {
			port: createRecordingPort(postedMessages),
			socket,
			websiteOrigin: 'https://example.com',
			approved: true,
			wantsToConnect: true,
		},
	} }]])

	await modules.queueTerminalReply(terminalReply)
	assert.equal(await modules.flushPendingTerminalRepliesForSocket(websiteTabConnections, socket), 1)
	assert.equal(await modules.attemptQueuedTerminalReplyDelivery(websiteTabConnections, terminalReply.uniqueRequestIdentifier), true)
	assert.equal(postedMessages.length, 1)
	assert.deepEqual(await modules.getPendingTerminalReplies(), [])
})

test('corrupt terminal reply storage recovers and delivers the next rejection once', async () => {
	const postedMessages: unknown[] = []
	const socket = uniqueRequestIdentifier.requestSocket
	const socketKey = modules.websiteSocketToString(socket)
	const websiteTabConnections = new Map([[socket.tabId, { connections: {
		[socketKey]: {
			port: createRecordingPort(postedMessages),
			socket,
			websiteOrigin: 'https://example.com',
			approved: true,
			wantsToConnect: true,
		},
	} }]])
	const terminalReply = {
		...pendingTransaction.originalRequestParameters,
		type: 'result' as const,
		error: { code: 4001, message: 'User denied transaction signature' },
		uniqueRequestIdentifier,
	}
	browserMock.storageState.pendingTerminalReplies = { malformed: true }
	browserMock.storageState.popupRefreshGeneration = 17

	assert.equal(await withSilencedConsole(async () => await modules.queueTerminalReplyAndAttemptDelivery(websiteTabConnections, terminalReply)), true)

	assert.equal(postedMessages.length, 1)
	assert.deepEqual(await modules.getPendingTerminalReplies(), [])
	assert.equal(browserMock.storageState.popupRefreshGeneration, 17)
	const diagnostics = browserMock.storageState.interceptorErrorDiagnostics
	assert.ok(Array.isArray(diagnostics))
	assert.equal(diagnostics.at(-1)?.code, 'pending_terminal_replies_corrupt')
})

test('connected socket retries a transient terminal reply storage read failure without another reconnect', async () => {
	delete browserMock.storageState.pendingTerminalReplies
	const postedMessages: unknown[] = []
	const socket = uniqueRequestIdentifier.requestSocket
	const socketKey = modules.websiteSocketToString(socket)
	const terminalReply = {
		...pendingTransaction.originalRequestParameters,
		type: 'result' as const,
		error: { code: 4001, message: 'User denied transaction signature' },
		uniqueRequestIdentifier,
	}
	await modules.queueTerminalReplyAndAttemptDelivery(new Map(), terminalReply)
	const storedReplyBeforeFailure = structuredClone(browserMock.storageState.pendingTerminalReplies)
	const websiteTabConnections = new Map([[socket.tabId, { connections: {
		[socketKey]: {
			port: createRecordingPort(postedMessages),
			socket,
			websiteOrigin: 'https://example.com',
			approved: true,
			wantsToConnect: true,
		},
	} }]])
	let storageFailuresRemaining = 1
	browserMock.setStorageGetHandler(async (_keys, readStoredItems) => {
		if (storageFailuresRemaining > 0) {
			storageFailuresRemaining -= 1
			throw new Error('storage temporarily unavailable')
		}
		return readStoredItems()
	})
	const connectedPort = websiteTabConnections.get(socket.tabId)?.connections[socketKey]?.port
	if (connectedPort === undefined) throw new Error('missing connected terminal reply test port')

	assert.equal(await withSilencedConsole(async () => await modules.flushPendingTerminalRepliesForConnectedPortWithRetry(websiteTabConnections, socket, connectedPort)), 0)
	assert.deepEqual(browserMock.storageState.pendingTerminalReplies, storedReplyBeforeFailure)
	assert.equal(postedMessages.length, 0)

	const deadline = Date.now() + 2_000
	while (postedMessages.length === 0) {
		if (Date.now() > deadline) throw new Error('Timed out waiting for connected socket terminal reply retry')
		await new Promise((resolve) => setTimeout(resolve, 10))
	}
	browserMock.setStorageGetHandler(undefined)
	assert.equal(postedMessages.length, 1)
	assert.deepEqual(await modules.getPendingTerminalReplies(), [])
})

test('concurrent terminal reply flushes serialize storage reads and deliver once', async () => {
	delete browserMock.storageState.pendingTerminalReplies
	const postedMessages: unknown[] = []
	const socket = uniqueRequestIdentifier.requestSocket
	const socketKey = modules.websiteSocketToString(socket)
	const terminalReply = {
		...pendingTransaction.originalRequestParameters,
		type: 'result' as const,
		error: { code: 4001, message: 'User denied transaction signature' },
		uniqueRequestIdentifier,
	}
	await modules.queueTerminalReplyAndAttemptDelivery(new Map(), terminalReply)
	const websiteTabConnections = new Map([[socket.tabId, { connections: {
		[socketKey]: {
			port: createRecordingPort(postedMessages),
			socket,
			websiteOrigin: 'https://example.com',
			approved: true,
			wantsToConnect: true,
		},
	} }]])
	let storageReadCount = 0
	let signalFirstReadStarted: (() => void) | undefined
	const firstReadStarted = new Promise<void>((resolve) => { signalFirstReadStarted = resolve })
	let releaseFirstRead: (() => void) | undefined
	const firstReadCanFinish = new Promise<void>((resolve) => { releaseFirstRead = resolve })
	browserMock.setStorageGetHandler(async (_keys, readStoredItems) => {
		storageReadCount += 1
		if (storageReadCount === 1) {
			signalFirstReadStarted?.()
			await firstReadCanFinish
		}
		return readStoredItems()
	})

	const firstFlush = modules.flushPendingTerminalRepliesForSocket(websiteTabConnections, socket)
	await firstReadStarted
	const secondFlush = modules.flushPendingTerminalRepliesForSocket(websiteTabConnections, socket)
	await Promise.resolve()
	assert.equal(storageReadCount, 1)
	releaseFirstRead?.()
	assert.deepEqual(await Promise.all([firstFlush, secondFlush]), [1, 0])

	browserMock.setStorageGetHandler(undefined)
	assert.equal(postedMessages.length, 1)
	assert.deepEqual(await modules.getPendingTerminalReplies(), [])
})

test('startup pruning removes terminal replies for missing tabs and preserves live tabs', async () => {
	delete browserMock.storageState.pendingTerminalReplies
	const missingTabReply = {
		...pendingTransaction.originalRequestParameters,
		type: 'result' as const,
		error: { code: 4001, message: 'User denied transaction signature' },
		uniqueRequestIdentifier,
	}
	const liveTabId = uniqueRequestIdentifier.requestSocket.tabId + 1
	const liveTabReply = {
		...missingTabReply,
		uniqueRequestIdentifier: {
			requestId: uniqueRequestIdentifier.requestId + 1,
			requestSocket: { ...uniqueRequestIdentifier.requestSocket, tabId: liveTabId },
		},
	}
	const noConnections = new Map()
	await modules.queueTerminalReplyAndAttemptDelivery(noConnections, missingTabReply)
	await modules.queueTerminalReplyAndAttemptDelivery(noConnections, liveTabReply)
	browserMock.storageState.popupRefreshGeneration = 23
	browserMock.setLiveTabIds([liveTabId])

	assert.equal(await modules.prunePendingTerminalRepliesForMissingTabs(), 1)
	const remainingReplies = await modules.getPendingTerminalReplies()
	assert.equal(remainingReplies.length, 1)
	assert.equal(remainingReplies[0]?.uniqueRequestIdentifier.requestSocket.tabId, liveTabId)
	assert.equal(browserMock.storageState.popupRefreshGeneration, 23)
	delete browserMock.storageState.pendingTerminalReplies
})


// Chrome refuses to focus, open or close tabs and windows while the user drags a tab. Missing tabs and windows are already ignored by the browser helpers, so a failure like this is what reaches the confirmation window cleanup.
const TAB_DRAG_ERROR_MESSAGE = 'Tabs cannot be edited right now (user may be dragging a tab).'

function connectRequestingWebsite() {
	const postedMessages: unknown[] = []
	const socket = uniqueRequestIdentifier.requestSocket
	const websiteTabConnections = new Map([[socket.tabId, { connections: {
		[modules.websiteSocketToString(socket)]: { port: createRecordingPort(postedMessages), socket, websiteOrigin: 'https://example.com', approved: true, wantsToConnect: true },
	} }]])
	return { postedMessages, websiteTabConnections }
}

const getRepliesToWebsite = (postedMessages: readonly unknown[]) => postedMessages.filter((message) => isRecord(message) && message.type === 'result')

// Fails focusing the website's tab, which the cleanup does once the confirmation queue is empty, and records how many replies the website had received by then.
function failFocusingTheWebsiteTab(postedMessages: readonly unknown[]) {
	const repliesReceivedBeforeCleanup: number[] = []
	browserMock.setLiveTabIds([uniqueRequestIdentifier.requestSocket.tabId])
	browserMock.setTabUpdateHandler(async () => {
		repliesReceivedBeforeCleanup.push(getRepliesToWebsite(postedMessages).length)
		throw new Error(TAB_DRAG_ERROR_MESSAGE)
	})
	return repliesReceivedBeforeCleanup
}

async function assertConfirmationViewFailureWasReported() {
	const reportedError = await getLatestUnexpectedError()
	assert.equal(reportedError?.data.code, 'confirm_transaction_view_update_failed')
	assert.equal(reportedError?.data.message, TAB_DRAG_ERROR_MESSAGE)
}

test('approving a simulated transaction answers the website before the window cleanup, whose failure is reported', async () => {
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [withSimulatedTransactionResult(pendingTransaction)] })
	const { postedMessages, websiteTabConnections } = connectRequestingWebsite()
	const repliesReceivedBeforeCleanup = failFocusingTheWebsiteTab(postedMessages)

	const delivered = await withSilencedConsole(async () => await modules.resolvePendingTransactionOrMessage(simulator.ethereum, simulator.tokenPriceService, websiteTabConnections, await createAcceptConfirmation()))

	assert.equal(delivered, true)
	assert.deepEqual(repliesReceivedBeforeCleanup, [1])
	const [reply] = getRepliesToWebsite(postedMessages)
	if (!isRecord(reply)) throw new Error('Missing reply to the website')
	assert.equal(reply.method, 'eth_sendTransaction')
	assert.equal(reply.result, modules.EthereumBytes32.serialize(signedTransaction.hash))
	assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [])
	assert.deepEqual(await modules.getPendingTerminalReplies(), [])
	assert.equal((await modules.getInterceptorTransactionStack()).operations.length, 1)
	await assertConfirmationViewFailureWasReported()
})

test('rejecting a transaction answers the website before the window cleanup, whose failure is reported', async () => {
	const { postedMessages, websiteTabConnections } = connectRequestingWebsite()
	const repliesReceivedBeforeCleanup: number[] = []
	browserMock.setLiveWindowIds([pendingTransaction.popupOrTabId.id])
	browserMock.setWindowRemoveHandler(async () => {
		repliesReceivedBeforeCleanup.push(getRepliesToWebsite(postedMessages).length)
		throw new Error(TAB_DRAG_ERROR_MESSAGE)
	})

	const delivered = await withSilencedConsole(async () => await modules.resolvePendingTransactionOrMessage(simulator.ethereum, simulator.tokenPriceService, websiteTabConnections, {
		method: 'popup_confirmDialog',
		data: { action: 'reject', errorString: undefined, uniqueRequestIdentifier },
	}))

	assert.equal(delivered, true)
	assert.deepEqual(repliesReceivedBeforeCleanup, [1])
	const [reply] = getRepliesToWebsite(postedMessages)
	if (!isRecord(reply) || !isRecord(reply.error)) throw new Error('Missing rejection sent to the website')
	assert.equal(reply.method, 'eth_sendTransaction')
	assert.equal(reply.error.code, METAMASK_ERROR_USER_REJECTED_REQUEST)
	assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [])
	assert.deepEqual(await modules.getPendingTerminalReplies(), [])
	assert.deepEqual((await modules.getInterceptorTransactionStack()).operations, [])
	await assertConfirmationViewFailureWasReported()
})

test('approving a simulated message signature answers the website before the window cleanup, whose failure is reported', async () => {
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [] })
	const { postedMessages, websiteTabConnections } = connectRequestingWebsite()
	const message = '0x68656c6c6f'
	// Simulation mode signs for addresses it holds no key for, such as the default active address, with the mock private key 2.
	const expectedSignature = await privateKeyToAccount(bytes32String(2n)).signMessage({ message: 'hello' })
	const request = { method: 'personal_sign', params: [message, addressString(activeAddress)], interceptorRequest: true as const, usingInterceptorWithoutSigner: false, uniqueRequestIdentifier }
	const signRequest = { method: 'personal_sign' as const, params: [message, activeAddress] as const }
	const website = { websiteOrigin: 'https://example.com', icon: undefined, title: undefined }
	assert.deepEqual(await modules.openConfirmTransactionDialogForMessage(simulator.ethereum, simulator.tokenPriceService, request, { kind: 'message', parameters: signRequest }, true, activeAddress, website, websiteTabConnections), { type: 'doNotReply' })
	const repliesReceivedBeforeCleanup = failFocusingTheWebsiteTab(postedMessages)

	const delivered = await withSilencedConsole(async () => await modules.resolvePendingTransactionOrMessage(simulator.ethereum, simulator.tokenPriceService, websiteTabConnections, await createAcceptConfirmation()))

	assert.equal(delivered, true)
	assert.deepEqual(repliesReceivedBeforeCleanup, [1])
	const [reply] = getRepliesToWebsite(postedMessages)
	if (!isRecord(reply)) throw new Error('Missing reply to the website')
	assert.equal(reply.method, 'personal_sign')
	assert.equal(reply.result, expectedSignature)
	assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [])
	assert.deepEqual(await modules.getPendingTerminalReplies(), [])
	const stackOperations = (await modules.getInterceptorTransactionStack()).operations
	assert.equal(stackOperations.length, 1)
	const [signedMessage] = stackOperations
	if (signedMessage?.type !== 'Message') throw new Error('Missing signed message on the simulation stack')
	assert.equal(signedMessage.signedMessageTransaction.fakeSignedFor, activeAddress)
	assert.deepEqual(signedMessage.signedMessageTransaction.originalRequestParameters, signRequest)
	await assertConfirmationViewFailureWasReported()
})

test('a request the website sends while the previous window is still being cleaned up opens its own window and the previous window is closed', async () => {
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [withSimulatedTransactionResult(pendingTransaction)] })
	const { postedMessages, websiteTabConnections } = connectRequestingWebsite()
	const previousWindow = pendingTransaction.popupOrTabId
	// The mock browser opens every new window with id 99.
	const nextRequestWindow = { type: 'popup', id: 99 }
	browserMock.setLiveWindowIds([previousWindow.id, nextRequestWindow.id])
	const removedWindowIds: number[] = []
	browserMock.setWindowRemoveHandler(async (windowId) => { removedWindowIds.push(windowId) })
	const nextRequestIdentifier = { ...uniqueRequestIdentifier, requestId: 2 }
	const nextSignRequest = { method: 'personal_sign' as const, params: ['0x68656c6c6f', activeAddress] as const }
	const nextRequest = { method: 'personal_sign', params: ['0x68656c6c6f', addressString(activeAddress)], interceptorRequest: true as const, usingInterceptorWithoutSigner: false, uniqueRequestIdentifier: nextRequestIdentifier }
	let nextRequestOutcome: unknown
	// The cleanup first refreshes the simulation view of the approved transaction. The website, which already has its answer, sends its next request while that refresh waits on the popup probe.
	browserMock.setRuntimeSendMessageHandler(async (message) => {
		if (message.method !== 'popup_isSimulationVisualizerOpen' || nextRequestOutcome !== undefined || getRepliesToWebsite(postedMessages).length !== 1) return
		nextRequestOutcome = 'pending'
		nextRequestOutcome = await modules.openConfirmTransactionDialogForMessage(simulator.ethereum, simulator.tokenPriceService, nextRequest, { kind: 'message', parameters: nextSignRequest }, true, activeAddress, pendingTransaction.website, websiteTabConnections)
	})

	const delivered = await modules.resolvePendingTransactionOrMessage(simulator.ethereum, simulator.tokenPriceService, websiteTabConnections, await createAcceptConfirmation())

	assert.equal(delivered, true)
	assert.deepEqual(nextRequestOutcome, { type: 'doNotReply' })
	assert.deepEqual((await modules.getPendingTransactionsAndMessages()).map((pending) => ({ uniqueRequestIdentifier: pending.uniqueRequestIdentifier, popupOrTabId: pending.popupOrTabId })), [{ uniqueRequestIdentifier: nextRequestIdentifier, popupOrTabId: nextRequestWindow }])
	assert.deepEqual(removedWindowIds, [previousWindow.id])
})

// Fails opening the simulation stack window, which the cleanup does after a Gnosis Safe proposal is stored, and records how many replies the website had received by then.
function failOpeningTheSimulationStackWindow(postedMessages: readonly unknown[]) {
	const repliesReceivedBeforeCleanup: number[] = []
	browserMock.setWindowCreateHandler(async () => {
		repliesReceivedBeforeCleanup.push(getRepliesToWebsite(postedMessages).length)
		throw new Error(TAB_DRAG_ERROR_MESSAGE)
	})
	return repliesReceivedBeforeCleanup
}

// A signing-mode Gnosis Safe proposal from the requesting website, reviewed against a Safe whose only owner is the test owner.
async function storeGnosisSafeProposalRequest(approvalStatus: { readonly status: 'WaitingForUser' } | { readonly status: 'WaitingForSigner' }) {
	fakeGnosisSafeContract.owners = [gnosisSafeTestOwnerAddress]
	const safeTx = createGnosisSafeTx(fakeRpcNetwork.chainId, activeAddress, { to: recipientAddress, value: 0n, input: new Uint8Array() }, 0n)
	const safeTxHash = BigInt(getGnosisSafeTxHash(safeTx))
	await modules.updateSafeTransactionStacks(() => [])
	await (await import('../../app/ts/background/settings.js')).changeSimulationMode({ simulationMode: false, rpcNetwork: fakeRpcNetwork, activeSigningSafeAddress: activeAddress })
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [{
		...pendingTransaction,
		simulationMode: false,
		approvalStatus,
		safeFlow: { kind: 'proposal', state: 'created', safeTransaction: {
			safeAddress: activeAddress,
			safeSignerAddress: gnosisSafeTestOwnerAddress,
			safeVersion: '1.4.1',
			threshold: 2n,
			reviewedSafeState: { version: '1.4.1', nonce: 0n, owners: [gnosisSafeTestOwnerAddress], threshold: 2n },
			safeTxHash,
			safeTx,
		} },
	}] })
	return { safeTx, safeTxHash }
}

// The proposal is stored once in its Gnosis Safe stack and mirrored once on the simulation stack, both with the expected owner signatures, even though opening the stack window failed afterwards.
async function assertGnosisSafeProposalWasStoredAndAnswered(postedMessages: readonly unknown[], safeTxHash: bigint, expectedSignatures: readonly { readonly signer: bigint, readonly signature: string }[]) {
	const [reply] = getRepliesToWebsite(postedMessages)
	if (!isRecord(reply)) throw new Error('Missing reply to the website')
	assert.equal(reply.method, 'eth_sendTransaction')
	assert.equal(reply.result, modules.EthereumBytes32.serialize(safeTxHash))
	assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [])
	assert.deepEqual(await modules.getPendingTerminalReplies(), [])
	const safeStacks = await modules.getGnosisSafeTransactionStacks()
	assert.equal(safeStacks.length, 1)
	assert.deepEqual(safeStacks[0]?.transactions.map((transaction) => ({ safeTxHash: transaction.safeTxHash, signatures: transaction.signatures })), [{ safeTxHash, signatures: expectedSignatures }])
	const mirroredProposals = (await modules.getInterceptorTransactionStack()).operations.flatMap((operation) =>
		operation.type === 'Transaction' && operation.preSimulationTransaction.safeTransaction?.safeTxHash === safeTxHash ? [operation.preSimulationTransaction.safeTransaction] : []
	)
	assert.equal(mirroredProposals.length, 1)
	assert.deepEqual(mirroredProposals[0]?.signatures, expectedSignatures)
	await assertConfirmationViewFailureWasReported()
}

test('adding a Gnosis Safe proposal to its stack answers the website with the proposal hash before opening the stack window, whose failure is reported', async () => {
	const { postedMessages, websiteTabConnections } = connectRequestingWebsite()
	const { safeTxHash } = await storeGnosisSafeProposalRequest({ status: 'WaitingForUser' })
	const repliesReceivedBeforeCleanup = failOpeningTheSimulationStackWindow(postedMessages)

	const delivered = await withSilencedConsole(async () => await modules.resolvePendingTransactionOrMessage(simulator.ethereum, simulator.tokenPriceService, websiteTabConnections, {
		method: 'popup_confirmDialog',
		data: { action: 'addToSafeStack', uniqueRequestIdentifier },
	}))

	assert.equal(delivered, true)
	assert.deepEqual(repliesReceivedBeforeCleanup, [1])
	await assertGnosisSafeProposalWasStoredAndAnswered(postedMessages, safeTxHash, [])
})

test('a Gnosis Safe owner signature answers the website with the proposal hash before opening the stack window, whose failure is reported', async () => {
	const { postedMessages, websiteTabConnections } = connectRequestingWebsite()
	await modules.updateUserAddressBookEntries(() => [createGnosisSafeAddressBookEntry({ safeSimulationSignerAddress: gnosisSafeTestOwnerAddress })])
	const { safeTx, safeTxHash } = await storeGnosisSafeProposalRequest({ status: 'WaitingForSigner' })
	const signature = await gnosisSafeTestOwnerAccount.signTypedData(EIP712Message.parse(gnosisSafeTxToTypedDataJson(safeTx)))
	const repliesReceivedBeforeCleanup = failOpeningTheSimulationStackWindow(postedMessages)

	const delivered = await withSilencedConsole(async () => await modules.resolvePendingTransactionOrMessage(simulator.ethereum, simulator.tokenPriceService, websiteTabConnections, {
		method: 'popup_confirmDialog',
		data: { action: 'signerIncluded', signerReply: signature, uniqueRequestIdentifier },
	}))

	assert.equal(delivered, true)
	assert.deepEqual(repliesReceivedBeforeCleanup, [1])
	await assertGnosisSafeProposalWasStoredAndAnswered(postedMessages, safeTxHash, [{ signer: gnosisSafeTestOwnerAddress, signature }])
})

// Records the website tab focused and the windows closed by the confirmation window cleanup, with the confirmation window of the pending request still open.
function recordConfirmationWindowCleanup() {
	const focusedTabIds: number[] = []
	const removedWindowIds: number[] = []
	browserMock.setLiveTabIds([uniqueRequestIdentifier.requestSocket.tabId])
	browserMock.setLiveWindowIds([pendingTransaction.popupOrTabId.id])
	browserMock.setTabUpdateHandler(async (tabId) => { focusedTabIds.push(tabId) })
	browserMock.setWindowRemoveHandler(async (windowId) => { removedWindowIds.push(windowId) })
	return { focusedTabIds, removedWindowIds }
}

test('failing to open the stack window after a Gnosis Safe proposal is stored still focuses the website and closes the confirmation window', async () => {
	const { postedMessages, websiteTabConnections } = connectRequestingWebsite()
	const { safeTxHash } = await storeGnosisSafeProposalRequest({ status: 'WaitingForUser' })
	const repliesReceivedBeforeCleanup = failOpeningTheSimulationStackWindow(postedMessages)
	const { focusedTabIds, removedWindowIds } = recordConfirmationWindowCleanup()

	const delivered = await withSilencedConsole(async () => await modules.resolvePendingTransactionOrMessage(simulator.ethereum, simulator.tokenPriceService, websiteTabConnections, {
		method: 'popup_confirmDialog',
		data: { action: 'addToSafeStack', uniqueRequestIdentifier },
	}))

	assert.equal(delivered, true)
	assert.deepEqual(repliesReceivedBeforeCleanup, [1])
	assert.deepEqual(focusedTabIds, [uniqueRequestIdentifier.requestSocket.tabId])
	assert.deepEqual(removedWindowIds, [pendingTransaction.popupOrTabId.id])
	await assertGnosisSafeProposalWasStoredAndAnswered(postedMessages, safeTxHash, [])
})

test('a terminal reply delivery that throws still focuses the website and closes the confirmation window, and the delivery error reaches the caller', async () => {
	const disconnectedPort = createDisconnectedPort()
	const socket = uniqueRequestIdentifier.requestSocket
	const websiteTabConnections = new Map([[socket.tabId, { connections: {
		[modules.websiteSocketToString(socket)]: { port: disconnectedPort.port, socket, websiteOrigin: 'https://example.com', approved: true, wantsToConnect: true },
	} }]])
	const { focusedTabIds, removedWindowIds } = recordConfirmationWindowCleanup()
	// Delivery to the disconnected port fails, so on Manifest V2 the website is asked to reconnect, and that request fails with an error delivery does not handle.
	const reconnectError = new Error('The website could not be asked to reconnect.')
	browserMock.setManifestVersion(2)
	browserMock.setTabMessageHandler(async () => { throw reconnectError })

	await assert.rejects(modules.resolvePendingTransactionOrMessage(simulator.ethereum, simulator.tokenPriceService, websiteTabConnections, {
		method: 'popup_confirmDialog',
		data: { action: 'reject', errorString: undefined, uniqueRequestIdentifier },
	}), reconnectError)

	assert.equal(disconnectedPort.getPostAttempts(), 1)
	assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [])
	assert.equal((await modules.getPendingTerminalReplies()).length, 1)
	assert.deepEqual(focusedTabIds, [socket.tabId])
	assert.deepEqual(removedWindowIds, [pendingTransaction.popupOrTabId.id])
})


// Dismissal is independent of simulation readiness: keep a durable rejection for disconnected websites.
test.each(['Crafting', 'Simulating', 'gas edited'] as const)('closing a confirmation with %s simulation settles its request', async state => {
	const editedRequest = {
		...pendingTransaction.originalRequestParameters,
		params: [{ ...pendingTransaction.originalRequestParameters.params[0], gas: 30_000n }],
	} as const
	const pending = state === 'gas edited'
		? { ...pendingTransaction, originalRequestParameters: editedRequest }
		: { ...pendingTransaction, transactionOrMessageCreationStatus: state }
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [pending] })
	await modules.resolvePendingTransactionOrMessage(simulator.ethereum, simulator.tokenPriceService, new Map(), {
		method: 'popup_confirmDialog', data: { action: 'noResponse', uniqueRequestIdentifier },
	})
	assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [])
	const replies = await modules.getPendingTerminalReplies()
	assert.equal(replies.length, 1)
	assert.ok(replies[0] && 'error' in replies[0])
	assert.equal(replies[0].error.code, 4001)
})

test('wallet result settles a request even if its gas simulation is stale', async () => {
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [{
		...pendingTransaction, simulationMode: false, approvalStatus: { status: 'WaitingForSigner' },
		originalRequestParameters: {
			...pendingTransaction.originalRequestParameters,
			params: [{ ...pendingTransaction.originalRequestParameters.params[0], gas: 30_000n }],
		},
	}] })
	await modules.resolvePendingTransactionOrMessage(simulator.ethereum, simulator.tokenPriceService, new Map(), {
		method: 'popup_confirmDialog', data: { action: 'signerIncluded', signerReply: modules.EthereumBytes32.serialize(signedTransaction.hash), uniqueRequestIdentifier },
	})
	assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [])
	assert.equal((await modules.getPendingTerminalReplies())[0]?.result, signedTransaction.hash)
})

// A page can reuse a request id after a restart, while the reply of the request that used it before is still undelivered.
const undeliveredReplyOfEarlierInstance = {
	...pendingTransaction.originalRequestParameters,
	type: 'result' as const,
	error: { code: METAMASK_ERROR_USER_REJECTED_REQUEST, message: 'User denied transaction signature' },
	uniqueRequestIdentifier,
}

test('a wallet result is not replaced by the undelivered reply of an earlier request with the same id', async () => {
	await modules.queueTerminalReplyAndAttemptDelivery(new Map(), undeliveredReplyOfEarlierInstance)
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [{ ...pendingTransaction, simulationMode: false, approvalStatus: { status: 'WaitingForSigner' } }] })
	await modules.resolvePendingTransactionOrMessage(simulator.ethereum, simulator.tokenPriceService, new Map(), {
		method: 'popup_confirmDialog', data: { action: 'signerIncluded', signerReply: modules.EthereumBytes32.serialize(signedTransaction.hash), uniqueRequestIdentifier },
	})
	assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [])
	const replies = await modules.getPendingTerminalReplies()
	assert.equal(replies.length, 1)
	assert.equal(replies[0]?.result, signedTransaction.hash)
})

test('startup does not close a request with the undelivered reply of an earlier request with the same id', async () => {
	await modules.queueTerminalReplyAndAttemptDelivery(new Map(), undeliveredReplyOfEarlierInstance)
	browserMock.setLiveWindowIds([pendingTransaction.popupOrTabId.id])
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [pendingTransaction] })
	await modules.resolvePendingRequestsForMissingConfirmationWindows(simulator.ethereum, simulator.tokenPriceService, new Map())
	const pending = await modules.getPendingTransactionsAndMessages()
	assert.deepEqual(pending.map(({ instanceId }) => instanceId), [pendingTransaction.instanceId])
})

test('startup recovers the success committed with a simulation even when the confirmation window is gone', async () => {
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [withSimulatedTransactionResult(pendingTransaction)] })
	browserMock.setStorageSetHandler(async (items, write) => {
		if ('pendingTerminalReplies' in items) throw new Error('interrupted finalization')
		write()
	})
	try {
		const confirmation = await createAcceptConfirmation()
		await assert.rejects(modules.resolvePendingTransactionOrMessage(simulator.ethereum, simulator.tokenPriceService, new Map(), confirmation), /interrupted finalization/)
	} finally {
		browserMock.setStorageSetHandler(undefined)
	}
	assert.equal((await modules.getInterceptorTransactionStack()).operations.length, 1)
	browserMock.setLiveWindowIds([])
	await modules.resolvePendingRequestsForMissingConfirmationWindows(simulator.ethereum, simulator.tokenPriceService, new Map())
	assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [])
	assert.equal((await modules.getPendingTerminalReplies())[0]?.result, signedTransaction.hash)
})

test('a request can still be added to the simulation when the saved receipts are unreadable', async () => {
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [withSimulatedTransactionResult(pendingTransaction)] })
	browserMock.storageState.confirmationReceipts = 'unsupported format'
	browserMock.storageState['interceptorLargeStateMigrated:confirmationReceipts'] = false
	await withSilencedConsole(async () => await modules.resolvePendingTransactionOrMessage(simulator.ethereum, simulator.tokenPriceService, new Map(), await createAcceptConfirmation()))
	assert.equal((await modules.getInterceptorTransactionStack()).operations.length, 1)
	assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [])
	assert.equal((await modules.getPendingTerminalReplies())[0]?.result, signedTransaction.hash)
})

for (const anotherIsQueued of [false, true]) test(`startup recovery of a committed request ${ anotherIsQueued ? 'shows the next request in' : 'closes' } the confirmation window that stayed open`, async () => {
	const committed = withSimulatedTransactionResult(pendingTransaction)
	const next = { ...committed, instanceId: crypto.randomUUID(), uniqueRequestIdentifier: { ...uniqueRequestIdentifier, requestId: 2 }, transactionIdentifier: 2n }
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: anotherIsQueued ? [committed, next] : [committed] })
	await modules.confirmRequestIntoInterceptorTransactionStack({ instance: committed, result: modules.EthereumBytes32.serialize(signedTransaction.hash) }, (stack) => stack)
	const windowId = committed.popupOrTabId.id
	browserMock.setLiveWindowIds([windowId])
	const removedWindowIds: number[] = []
	browserMock.setWindowRemoveHandler(async (removedWindowId) => { removedWindowIds.push(removedWindowId) })
	browserMock.sentMessages.length = 0
	await modules.resolvePendingRequestsForMissingConfirmationWindows(simulator.ethereum, simulator.tokenPriceService, new Map())
	const shownQueues = browserMock.sentMessages.flatMap((message) => message.method === 'popup_update_confirm_transaction_dialog_pending_transactions'
		? [UpdateConfirmTransactionDialogPendingTransactions.parse({ method: message.method, data: message.data }).data.pendingTransactionAndSignableMessages.map((request) => request.uniqueRequestIdentifier.requestId)]
		: [])
	assert.deepEqual(removedWindowIds, anotherIsQueued ? [] : [windowId])
	assert.deepEqual(shownQueues.at(-1), anotherIsQueued ? [2] : undefined)
	assert.equal((await modules.getPendingTerminalReplies())[0]?.result, signedTransaction.hash)
})

test('startup preserves valid records beside an unsupported pending transaction from a different release', async () => {
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [pendingTransaction] })
	const raw = browserMock.storageState.pendingTransactionsAndMessages
	assert.ok(Array.isArray(raw))
	const unsupported = { ...raw[0], safeFlow: { kind: 'future' } }
	browserMock.storageState.pendingTransactionsAndMessages = [unsupported, ...raw]
	const recovered = await withSilencedConsole(async () => await modules.getPendingTransactionsAndMessages())
	assert.equal(recovered.length, 1)
	assert.equal(recovered[0]?.instanceId, pendingTransaction.instanceId)
	const quarantine = Object.entries(browserMock.storageState).find(([key]) => key.startsWith('unsupportedPendingRequests:'))
	assert.deepEqual(quarantine?.[1], [unsupported])
})

for (const action of ['reject', 'noResponse'] as const) test(`an interrupted signer stays claimed until ${ action } reports an unknown wallet outcome`, async () => {
	browserMock.setLiveWindowIds([pendingTransaction.popupOrTabId.id])
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [{
		...pendingTransaction, simulationMode: false, approvalStatus: { status: 'WaitingForSigner' },
	}] })
	await withSilencedConsole(async () => await modules.resolvePendingRequestsForMissingConfirmationWindows(simulator.ethereum, simulator.tokenPriceService, new Map()))
	const [pending] = await modules.getPendingTransactionsAndMessages()
	assert.deepEqual(pending?.approvalStatus, { status: 'WaitingForSigner', interrupted: true })
	assert.deepEqual(await modules.getPendingTerminalReplies(), [])
	await modules.resolvePendingTransactionOrMessage(simulator.ethereum, simulator.tokenPriceService, new Map(), {
		method: 'popup_confirmDialog', data: { action, uniqueRequestIdentifier },
	})
	const [reply] = await modules.getPendingTerminalReplies()
	assert.ok(reply && 'error' in reply)
	assert.notEqual(reply.error.code, 4001)
	assert.match(reply.error.message, /Wallet outcome unknown/)
	assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [])
})

async function withUnavailableIndexedDb(run: () => Promise<void>) {
	const restoreIndexedDb = replaceGlobal('indexedDB', { open: () => { throw new Error('IndexedDB unavailable') } })
	try {
		await withSilencedConsole(run)
	} finally {
		restoreIndexedDb()
	}
}

test('rejecting while the receipt store is unavailable closes the request without claiming that nothing was simulated', async () => {
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [pendingTransaction] })
	await withUnavailableIndexedDb(async () => {
		await modules.resolvePendingTransactionOrMessage(simulator.ethereum, simulator.tokenPriceService, new Map(), {
			method: 'popup_confirmDialog', data: { action: 'reject', uniqueRequestIdentifier },
		})
	})
	assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [])
	const [reply] = await modules.getPendingTerminalReplies()
	assert.ok(reply && 'error' in reply && reply.error !== undefined)
	assert.notEqual(reply.error.code, METAMASK_ERROR_USER_REJECTED_REQUEST)
	assert.match(reply.error.message, /could not check whether it was already added/)
})

test('a wallet result is still delivered while the receipt store is unavailable', async () => {
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [{ ...pendingTransaction, simulationMode: false, approvalStatus: { status: 'WaitingForSigner' } }] })
	await withUnavailableIndexedDb(async () => {
		await modules.resolvePendingTransactionOrMessage(simulator.ethereum, simulator.tokenPriceService, new Map(), {
			method: 'popup_confirmDialog', data: { action: 'signerIncluded', signerReply: modules.EthereumBytes32.serialize(signedTransaction.hash), uniqueRequestIdentifier },
		})
	})
	assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [])
	assert.equal((await modules.getPendingTerminalReplies())[0]?.result, signedTransaction.hash)
})

test('startup closes orphaned requests while the receipt store is unavailable', async () => {
	browserMock.setLiveWindowIds([])
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [pendingTransaction] })
	await withUnavailableIndexedDb(async () => {
		await modules.resolvePendingRequestsForMissingConfirmationWindows(simulator.ethereum, simulator.tokenPriceService, new Map())
	})
	assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [])
	assert.equal((await modules.getPendingTerminalReplies()).length, 1)
})
