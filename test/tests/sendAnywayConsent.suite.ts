import * as assert from 'assert'
import { beforeEach, describe, test } from 'bun:test'
import { getInterceptorErrorDiagnostics, getLatestUnexpectedError } from '../../app/ts/background/errorDiagnosticsStorage.js'
import { replaceProperty } from '../harness/globals.js'
import { withSilencedConsole } from './consoleSilence.js'
import { currentWorkerId } from '../../app/ts/background/workerIdentity.js'
import { getReviewedResultId, stringifyCanonically } from '../../app/ts/background/reviewedResult.js'
import { activeAddress, addressString, browserMock, createAcceptConfirmation, createGnosisSafeAddressBookEntry, createGnosisSafeTx, createWebsitePort, EIP712Message, fakeRpcNetwork, fakeGnosisSafeContract, getPopupReviewedResultId, getPendingGnosisSafeProposal, getGnosisSafeTxHash, isRecord, modules, pendingTransaction, popupVisualisation, recipientAddress, gnosisSafeTestOwnerAddress, gnosisSafeTxToTypedDataJson, type SimulatedTransactionOutcome, simulator, uniqueRequestIdentifier, withSimulatedTransactionResult } from './confirmTransactionTestHarness.js'

describe('reviewed send-anyway consent in signing mode', () => {
	beforeEach(async () => await modules.changeSimulationMode({ simulationMode: false }))

const succeeded: SimulatedTransactionOutcome = { transactionStatus: 'Transaction Succeeded' }
const reverted: SimulatedTransactionOutcome = { transactionStatus: 'Transaction Failed', error: { code: -32000, message: 'execution reverted', decodedErrorMessage: 'execution reverted' } }

// A signing-mode transaction whose simulated result has the given outcome and quarantine flag.
function makeReviewedTransaction(outcome: SimulatedTransactionOutcome, quarantine: boolean, simulationConductedTimestamp = popupVisualisation.data.simulationState.simulationConductedTimestamp) {
	const reviewed = withSimulatedTransactionResult({ ...pendingTransaction, simulationMode: false }, outcome, quarantine)
	return { ...reviewed, popupVisualisation: { ...reviewed.popupVisualisation, data: { ...reviewed.popupVisualisation.data, simulationState: { ...reviewed.popupVisualisation.data.simulationState, simulationConductedTimestamp } } } }
}

function createSignerConnection() {
	const postedMessages: unknown[] = []
	const socket = uniqueRequestIdentifier.requestSocket
	const websiteTabConnections = new Map([[socket.tabId, {
		connections: {
			[modules.websiteSocketToString(socket)]: {
				port: createWebsitePort(socket, 0, postedMessages),
				socket,
				websiteOrigin: 'https://example.com',
				approved: true,
				wantsToConnect: true,
			},
		},
	}]])
	const getSignerRequest = () => postedMessages.find((message) => isRecord(message) && message.type === 'forwardToSigner')
	const wasForwardedToSigner = () => getSignerRequest() !== undefined
	const getForwardedSigner = () => {
		const signerRequest = getSignerRequest()
		return isRecord(signerRequest) && Array.isArray(signerRequest.params) ? signerRequest.params[0] : undefined
	}
	return { websiteTabConnections, wasForwardedToSigner, getForwardedSigner }
}

type AcceptConfirmation = Awaited<ReturnType<typeof createAcceptConfirmation>>
const resolveAccept = async (websiteTabConnections: ReturnType<typeof createSignerConnection>['websiteTabConnections'], accept: AcceptConfirmation, selectedSigner?: bigint) => {
	const refreshedSafeSignerSelection = selectedSigner === undefined ? undefined : { selectedSigner, verificationError: undefined }
	return await modules.resolvePendingTransactionOrMessage(simulator.ethereum, simulator.tokenPriceService, websiteTabConnections, accept, refreshedSafeSignerSelection)
}

function prepareGnosisSafeWithTwoOwners(reviewedOwner: bigint, selectedOwner: bigint) {
	fakeGnosisSafeContract.owners = [reviewedOwner, selectedOwner]
	fakeGnosisSafeContract.threshold = 2n
	fakeGnosisSafeContract.nonce = 0n
	const safeTx = createGnosisSafeTx(fakeRpcNetwork.chainId, activeAddress, { to: recipientAddress, value: 0n, input: new Uint8Array() }, 0n)
	fakeGnosisSafeContract.transactionHash = BigInt(getGnosisSafeTxHash(safeTx))
	return safeTx
}

async function getStoredRequest() {
	const [stored] = await modules.getPendingTransactionsAndMessages()
	if (stored === undefined) throw new Error('Expected the request to stay pending')
	return stored
}

const refreshConfirmMetadata = async () => await modules.refreshPopupConfirmTransactionMetadata(simulator.ethereum, simulator.tokenPriceService, undefined)
const getConfirmDialogUpdates = () => browserMock.sentMessages.filter((message) => message.method === 'popup_update_confirm_transaction_dialog' || message.method === 'popup_update_confirm_transaction_dialog_pending_transactions')

// Refreshes once as a control, then again with the request resolved right after the refresh persists its result, which is during its awaits and before it reads the queue back.
async function assertMetadataRefreshSendsNothingOnceRequestIsResolved() {
	await refreshConfirmMetadata()
	assert.equal(getConfirmDialogUpdates().length, 2, 'an unresolved request gets both dialog updates')

	browserMock.sentMessages.length = 0
	browserMock.setStorageSetHandler(async (items, writeStoredItems) => {
		writeStoredItems()
		if ('pendingTransactionsAndMessages' in items) browserMock.storageState.pendingTransactionsAndMessages = []
	})
	try {
		await refreshConfirmMetadata()
	} finally {
		browserMock.setStorageSetHandler(undefined)
	}
	assert.deepEqual(await modules.getPendingTransactionsAndMessages(), [])
	assert.deepEqual(getConfirmDialogUpdates(), [], 'the popup rejects an empty queue, so nothing is sent')
}

test('a metadata refresh sends nothing when the transaction is resolved during its awaits', async () => {
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [makeReviewedTransaction(succeeded, false)] })
	await assertMetadataRefreshSendsNothingOnceRequestIsResolved()
})

test('a metadata refresh sends nothing when the signature request is resolved during its awaits', async () => {
	const { websiteTabConnections } = createSignerConnection()
	const signRequest = { method: 'personal_sign' as const, params: ['0x68656c6c6f', activeAddress] as const }
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [] })
	await modules.openConfirmTransactionDialogForMessage(simulator.ethereum, simulator.tokenPriceService, { ...signRequest, interceptorRequest: true as const, usingInterceptorWithoutSigner: false, uniqueRequestIdentifier }, { kind: 'message', parameters: signRequest }, false, activeAddress, pendingTransaction.website, websiteTabConnections)
	browserMock.sentMessages.length = 0
	await assertMetadataRefreshSendsNothingOnceRequestIsResolved()
})

test('the reviewed-result id ignores approval status, popup window and field order, and changes with the result, request or Gnosis Safe signer', async () => {
	const reviewed = makeReviewedTransaction(succeeded, false)
	const reviewedId = getReviewedResultId(reviewed)
	assert.equal(getReviewedResultId({ ...reviewed, approvalStatus: { status: 'SignerError' as const, code: 4001, message: 'User rejected' } }), reviewedId)
	assert.equal(getReviewedResultId({ ...reviewed, popupOrTabId: { type: 'tab' as const, id: 7 } }), reviewedId)
	assert.equal(getReviewedResultId({ popupVisualisation: reviewed.popupVisualisation, ...reviewed }), reviewedId, 'moving a field first keeps the id')
	assert.notEqual(getReviewedResultId(makeReviewedTransaction(reverted, false)), reviewedId)
	assert.notEqual(getReviewedResultId(makeReviewedTransaction(succeeded, true)), reviewedId)
	assert.notEqual(getReviewedResultId({ ...reviewed, originalRequestParameters: { ...reviewed.originalRequestParameters, params: [{ ...reviewed.originalRequestParameters.params[0], value: 1n }] } }), reviewedId)
	assert.notEqual(getReviewedResultId({ ...reviewed, safeFlow: { kind: 'directExecution', safeExecutionSignerAddress: recipientAddress, safeExecutionOriginalRequestParameters: reviewed.originalRequestParameters } }), reviewedId)
})

test('the reviewed-result id binds signing inputs even while the displayed visualization is unchanged', async () => {
	const { websiteTabConnections } = createSignerConnection()
	const signRequest = { method: 'personal_sign' as const, params: ['0x6869', activeAddress] as const }
	const request = { ...signRequest, interceptorRequest: true as const, usingInterceptorWithoutSigner: false, uniqueRequestIdentifier }
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [] })
	await modules.openConfirmTransactionDialogForMessage(simulator.ethereum, simulator.tokenPriceService, request, { kind: 'message', parameters: signRequest }, false, activeAddress, pendingTransaction.website, websiteTabConnections)
	const pending = await getStoredRequest()
	if (pending.type !== 'SignableMessage') throw new Error('Expected a signature request')
	const signedMessageTransaction = pending.signedMessageTransaction
	const reviewedId = getReviewedResultId(pending)
	assert.notEqual(getReviewedResultId({ ...pending, signedMessageTransaction: { ...signedMessageTransaction, fakeSignedFor: recipientAddress } }), reviewedId)
	assert.notEqual(getReviewedResultId({ ...pending, signedMessageTransaction: { ...signedMessageTransaction, safeMessageReview: { text: 'Changed Gnosis Safe review', isTypedData: false } } }), reviewedId)
})

test('the canonical encoding sorts nested keys, keeps array order, encodes bigints and bytes as hex and drops undefined object fields', () => {
	const encoded = stringifyCanonically({
		b: 255n,
		a: { z: new Uint8Array([0, 255]), y: new Uint8Array(), x: undefined },
		list: [{ d: -1n, c: null }, undefined, [2n, 1n]],
		when: new Date(0),
	})
	assert.equal(encoded, '{"a":{"y":"0x","z":"0x00ff"},"b":"0xff","list":[{"c":null,"d":"0x-1"},null,["0x2","0x1"]],"when":"1970-01-01T00:00:00.000Z"}')
})

// Pinned so encoding changes are deliberate. This fixture includes the persisted confirmationRunId added with failed-transaction previews; update the digest only with the fixture or reviewed fields. The instance id is reviewed so an identical replacement needs its own approval.
test('the reviewed-result id of a fixed request does not change', () => {
	assert.equal(getReviewedResultId(pendingTransaction), '0x3b0179fe20c86d4f0044bceb17c6c3db3a5430df3519501c67782880b1b26eb9')
})

test('the background stamps the reviewed-result id of the stored request on the popup copy of a transaction, a signature request and a Gnosis Safe co-signing request', async () => {
	const assertPopupCopyCarriesStoredId = (stored: Awaited<ReturnType<typeof getStoredRequest>>, kind: string) => {
		const popupCopy = modules.toPopupPendingTransactionOrSignableMessage(stored)
		assert.equal(popupCopy.reviewedResultId, getReviewedResultId(stored), `${ kind }: the popup copy carries the stored request's id`)
		assert.equal(getPopupReviewedResultId(stored), getReviewedResultId(stored), `${ kind }: the id survives the message round trip unchanged`)
	}
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [makeReviewedTransaction(succeeded, false)] })
	assertPopupCopyCarriesStoredId(await getStoredRequest(), 'transaction')

	const { websiteTabConnections } = createSignerConnection()
	const personalSign = { method: 'personal_sign' as const, params: ['0x68656c6c6f', activeAddress] as const }
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [] })
	await modules.openConfirmTransactionDialogForMessage(simulator.ethereum, simulator.tokenPriceService, { ...personalSign, interceptorRequest: true as const, usingInterceptorWithoutSigner: false, uniqueRequestIdentifier }, { kind: 'message', parameters: personalSign }, false, activeAddress, pendingTransaction.website, websiteTabConnections)
	const signatureRequest = await getStoredRequest()
	assert.equal(signatureRequest.type, 'SignableMessage')
	assertPopupCopyCarriesStoredId(signatureRequest, 'signature request')

	const safeTx = prepareGnosisSafeWithTwoOwners(recipientAddress, gnosisSafeTestOwnerAddress)
	await modules.updateUserAddressBookEntries(() => [createGnosisSafeAddressBookEntry({ safeVersion: '1.4.1' })])
	await modules.updateTabState(uniqueRequestIdentifier.requestSocket.tabId, (state) => ({ ...state, signerAccounts: [recipientAddress], activeSigningAddress: recipientAddress, signerChain: fakeRpcNetwork.chainId }))
	const coSign = { method: 'eth_signTypedData_v4' as const, params: [activeAddress, EIP712Message.parse(gnosisSafeTxToTypedDataJson(safeTx))] as const }
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [] })
	await modules.openConfirmTransactionDialogForMessage(simulator.ethereum, simulator.tokenPriceService, { ...coSign, interceptorRequest: true as const, usingInterceptorWithoutSigner: false, uniqueRequestIdentifier }, { kind: 'message', parameters: coSign }, false, activeAddress, pendingTransaction.website, websiteTabConnections)
	const coSignRequest = await getStoredRequest()
	assert.notEqual(coSignRequest.type === 'SignableMessage' ? coSignRequest.safeMessageCoSignSnapshot : undefined, undefined, 'the stored request is a Gnosis Safe co-signing request')
	assertPopupCopyCarriesStoredId(coSignRequest, 'Gnosis Safe co-signing request')
	// The Safe signer is reviewed content even though the popup copy does not carry the snapshot.
	if (coSignRequest.type !== 'SignableMessage' || coSignRequest.safeMessageCoSignSnapshot === undefined) throw new Error('Expected a Gnosis Safe co-signing request')
	assert.notEqual(getReviewedResultId({ ...coSignRequest, safeMessageCoSignSnapshot: { ...coSignRequest.safeMessageCoSignSnapshot, safeSignerAddress: gnosisSafeTestOwnerAddress } }), getReviewedResultId(coSignRequest))
})

// Returns a wait for storage reads to stop, which is when started work is blocked, such as on the pending-request lock.
function countStorageReads() {
	let storageReads = 0
	browserMock.setStorageGetHandler(async (_keys, readStoredItems) => {
		storageReads += 1
		return readStoredItems()
	})
	return async () => {
		let observedReads = -1
		while (observedReads !== storageReads) {
			observedReads = storageReads
			for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setTimeout(resolve, 0))
		}
	}
}

test('honours an accept across approval-status changes and refuses it after the reviewed result changes', async () => {
	const { websiteTabConnections, wasForwardedToSigner } = createSignerConnection()
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [makeReviewedTransaction(succeeded, false)] })
	const acceptBeforeSignerRoundTrip = await createAcceptConfirmation()
	// A failed signer round trip changes only the approval status, so the result the user reviewed is unchanged.
	await modules.updateStoredPendingRequest(uniqueRequestIdentifier, (pending) => ({ ...pending, approvalStatus: { status: 'SignerError' as const, code: 4001, message: 'User rejected' } }))
	await modules.updateStoredPendingRequest(uniqueRequestIdentifier, (pending) => ({ ...pending, approvalStatus: { status: 'WaitingForUser' as const } }))
	assert.equal(await resolveAccept(websiteTabConnections, acceptBeforeSignerRoundTrip), true)
	assert.equal(wasForwardedToSigner(), true)

	const second = createSignerConnection()
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [makeReviewedTransaction(succeeded, false)] })
	const acceptBeforeResultChange = await createAcceptConfirmation()
	await modules.updateStoredPendingRequest(uniqueRequestIdentifier, () => makeReviewedTransaction(succeeded, true))
	assert.equal(await resolveAccept(second.websiteTabConnections, acceptBeforeResultChange), false)
	assert.equal(second.wasForwardedToSigner(), false)
	assert.equal((await getStoredRequest()).approvalStatus.status, 'WaitingForUser')
})

test('a retried recovery marks only wallet requests left by an earlier worker as interrupted', async () => {
	const { websiteTabConnections, wasForwardedToSigner } = createSignerConnection()
	const reviewed = makeReviewedTransaction(succeeded, false)
	const leftByEarlierWorker = { ...reviewed, instanceId: 'claimed by an earlier worker', uniqueRequestIdentifier: { ...uniqueRequestIdentifier, requestId: uniqueRequestIdentifier.requestId + 1 }, approvalStatus: { status: 'WaitingForSigner' as const, claimedByWorker: 'earlier worker' } }
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [reviewed, leftByEarlierWorker] })
	assert.equal(await resolveAccept(websiteTabConnections, await createAcceptConfirmation()), true)
	assert.equal(wasForwardedToSigner(), true)

	browserMock.setLiveWindowIds([pendingTransaction.popupOrTabId.id])
	await withSilencedConsole(async () => await modules.resolvePendingRequestsForMissingConfirmationWindows(simulator.ethereum, simulator.tokenPriceService, websiteTabConnections))

	assert.deepEqual((await modules.getPendingTransactionsAndMessages()).map(({ approvalStatus }) => approvalStatus), [
		{ status: 'WaitingForSigner', claimedByWorker: currentWorkerId },
		{ status: 'WaitingForSigner', interrupted: true },
	])
})

test('a recovery does not mark a request that this worker claims while the recovery waits for the pending requests', async () => {
	const { websiteTabConnections, wasForwardedToSigner } = createSignerConnection()
	const reviewed = makeReviewedTransaction(succeeded, false)
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [{ ...reviewed, approvalStatus: { status: 'WaitingForSigner' } }] })
	browserMock.setLiveWindowIds([pendingTransaction.popupOrTabId.id])
	const waitForStorageReadsToSettle = countStorageReads()
	const windowLookupReached = Promise.withResolvers<void>()
	const continueWindowLookup = Promise.withResolvers<void>()
	const getWindow = browser.windows.get
	const restoreGetWindow = replaceProperty(browser.windows, 'get', async (...parameters: Parameters<typeof getWindow>) => {
		windowLookupReached.resolve()
		await continueWindowLookup.promise
		return await getWindow(...parameters)
	})
	const continueWrite = Promise.withResolvers<void>()
	const diagnosticsBefore = (await getInterceptorErrorDiagnostics()).length
	try {
		// The recovery has read the claim of the earlier worker, which the wallet then declined.
		const recovery = modules.resolvePendingRequestsForMissingConfirmationWindows(simulator.ethereum, simulator.tokenPriceService, websiteTabConnections)
		await windowLookupReached.promise
		await modules.updateStoredPendingRequest(uniqueRequestIdentifier, () => reviewed)
		restoreGetWindow()

		// A write that is held back keeps the lock, so the new claim and then the recovery line up behind it.
		const accept = await createAcceptConfirmation()
		browserMock.setStorageSetHandler(async (_items, writeStoredItems) => {
			await continueWrite.promise
			return writeStoredItems()
		})
		const lockHolder = modules.updateStoredPendingRequest(uniqueRequestIdentifier, (pending) => pending)
		await waitForStorageReadsToSettle()
		const acceptance = resolveAccept(websiteTabConnections, accept)
		await waitForStorageReadsToSettle()
		continueWindowLookup.resolve()
		await waitForStorageReadsToSettle()
		continueWrite.resolve()
		await Promise.all([lockHolder, recovery])
		assert.equal(await acceptance, true)
	} finally {
		restoreGetWindow()
		browserMock.setStorageSetHandler(undefined)
		browserMock.setStorageGetHandler(undefined)
	}
	assert.equal(wasForwardedToSigner(), true)
	assert.deepEqual((await getStoredRequest()).approvalStatus, { status: 'WaitingForSigner', claimedByWorker: currentWorkerId })
	assert.equal((await getInterceptorErrorDiagnostics()).length, diagnosticsBefore)
})

test('refuses an accept that names stale reviewed content and keeps the request pending', async () => {
	const { websiteTabConnections, wasForwardedToSigner } = createSignerConnection()
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [makeReviewedTransaction(succeeded, false)] })
	const acceptForReviewedResult = await createAcceptConfirmation()
	// A new block re-simulates the request after the user clicked but before the background handled the accept.
	await modules.updateStoredPendingRequest(uniqueRequestIdentifier, () => makeReviewedTransaction(succeeded, false, new Date('2024-01-01T00:00:12.000Z')))

	assert.equal(await resolveAccept(websiteTabConnections, acceptForReviewedResult), false)
	assert.equal(wasForwardedToSigner(), false)
	assert.equal((await getStoredRequest()).approvalStatus.status, 'WaitingForUser')

	assert.equal(await resolveAccept(websiteTabConnections, await createAcceptConfirmation()), true)
	assert.equal(wasForwardedToSigner(), true)
})

test('refuses an accept when a refresh holding the pending-request lock commits a quarantined result before the accept claims the request', async () => {
	const { websiteTabConnections, wasForwardedToSigner } = createSignerConnection()
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [makeReviewedTransaction(succeeded, false)] })
	const waitForStorageReadsToSettle = countStorageReads()
	const acceptForReviewedResult = await createAcceptConfirmation()
	const refreshEntered = Promise.withResolvers<void>()
	const refreshReleased = Promise.withResolvers<void>()
	// The refresh holds the lock for as long as its write is held back.
	browserMock.setStorageSetHandler(async (_items, writeStoredItems) => {
		refreshEntered.resolve()
		await refreshReleased.promise
		return writeStoredItems()
	})
	const refresh = modules.updateStoredPendingRequest(uniqueRequestIdentifier, () => makeReviewedTransaction(succeeded, true, new Date('2024-01-01T00:00:12.000Z')))
	await refreshEntered.promise

	const acceptance = resolveAccept(websiteTabConnections, acceptForReviewedResult)
	await waitForStorageReadsToSettle()
	refreshReleased.resolve()
	await refresh
	browserMock.setStorageSetHandler(undefined)

	assert.equal(await acceptance, false)
	assert.equal(wasForwardedToSigner(), false)
	const refreshed = await getStoredRequest()
	assert.equal(refreshed.approvalStatus.status, 'WaitingForUser', 'the refreshed result is not claimed by the stale accept')
	assert.notEqual(getPopupReviewedResultId(refreshed), acceptForReviewedResult.data.reviewedResultId)

	assert.equal(await resolveAccept(websiteTabConnections, await createAcceptConfirmation(uniqueRequestIdentifier, true)), true)
	assert.equal(wasForwardedToSigner(), true)
	assert.equal((await getStoredRequest()).approvalStatus.status, 'WaitingForSigner')
})

test('requires the send-anyway override for failing and quarantined transactions', async () => {
	for (const reviewed of [makeReviewedTransaction(reverted, false), makeReviewedTransaction(succeeded, true)]) {
		const { websiteTabConnections, wasForwardedToSigner } = createSignerConnection()
		await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [reviewed] })

		assert.equal(await resolveAccept(websiteTabConnections, await createAcceptConfirmation()), false)
		assert.equal(wasForwardedToSigner(), false)
		assert.equal((await getStoredRequest()).approvalStatus.status, 'WaitingForUser')

		assert.equal(await resolveAccept(websiteTabConnections, await createAcceptConfirmation(uniqueRequestIdentifier, true)), true)
		assert.equal(wasForwardedToSigner(), true)
	}
})

test('refuses an accept for a transaction whose simulation failed or has no result for it, even with the send-anyway override', async () => {
	const reviewed = makeReviewedTransaction(succeeded, false)
	const simulationError = { code: -32000, message: 'simulation failed', decodedErrorMessage: 'simulation failed' }
	const failedSimulation = { ...reviewed, popupVisualisation: { statusCode: 'failed' as const, data: { ...reviewed.popupVisualisation.data, error: simulationError } } }
	const failedSimulationState = { ...reviewed, popupVisualisation: { ...reviewed.popupVisualisation, data: { ...reviewed.popupVisualisation.data, visualizedSimulationState: { success: false as const, jsonRpcError: { jsonrpc: '2.0' as const, id: 1, error: simulationError }, visualizedBlocks: [] } } } }
	const missingResult = { ...reviewed, popupVisualisation: { ...reviewed.popupVisualisation, data: { ...reviewed.popupVisualisation.data, visualizedSimulationState: { success: true as const, visualizedBlocks: [] } } } }
	for (const rejectOnly of [failedSimulation, failedSimulationState, missingResult]) {
		for (const forceSend of [false, true]) {
			const { websiteTabConnections, wasForwardedToSigner } = createSignerConnection()
			await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [rejectOnly] })
			browserMock.sentMessages.length = 0
			const unexpectedErrorBeforeAccept = await getLatestUnexpectedError()

			assert.equal(await resolveAccept(websiteTabConnections, await createAcceptConfirmation(uniqueRequestIdentifier, forceSend)), false)
			assert.equal(wasForwardedToSigner(), false)
			assert.equal((await getStoredRequest()).approvalStatus.status, 'WaitingForUser')
			assert.equal(browserMock.sentMessages.some((message) => message.method === 'popup_update_confirm_transaction_dialog_pending_transactions'), true, 'the refusal redraws the popup')
			assert.deepEqual(await getLatestUnexpectedError(), unexpectedErrorBeforeAccept, 'the refusal is not reported as an unexpected error')
		}
	}
})

test('forwards a successful, non-quarantined transaction without the send-anyway override', async () => {
	const { websiteTabConnections, wasForwardedToSigner } = createSignerConnection()
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [makeReviewedTransaction(succeeded, false)] })

	assert.equal(await resolveAccept(websiteTabConnections, await createAcceptConfirmation()), true)
	assert.equal(wasForwardedToSigner(), true)
})

test('requires the send-anyway override for a quarantined signature request', async () => {
	const { websiteTabConnections, wasForwardedToSigner } = createSignerConnection()
	const signRequest = { method: 'personal_sign' as const, params: ['0x68656c6c6f', activeAddress] as const }
	const request = { ...signRequest, interceptorRequest: true as const, usingInterceptorWithoutSigner: false, uniqueRequestIdentifier }
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [] })
	assert.deepEqual(await modules.openConfirmTransactionDialogForMessage(simulator.ethereum, simulator.tokenPriceService, request, { kind: 'message', parameters: signRequest }, false, activeAddress, pendingTransaction.website, websiteTabConnections), { type: 'doNotReply' })
	await modules.updateStoredPendingRequest(uniqueRequestIdentifier, (pending) => {
		if (pending.type !== 'SignableMessage' || pending.transactionOrMessageCreationStatus !== 'Simulated') throw new Error('Expected a simulated signature request')
		return { ...pending, visualizedPersonalSignRequest: { ...pending.visualizedPersonalSignRequest, quarantine: true, quarantineReasons: ['The message targets a known scam contract.'] } }
	})

	assert.equal(await resolveAccept(websiteTabConnections, await createAcceptConfirmation()), false)
	assert.equal(wasForwardedToSigner(), false)
	assert.equal((await getStoredRequest()).approvalStatus.status, 'WaitingForUser')

	assert.equal(await resolveAccept(websiteTabConnections, await createAcceptConfirmation(uniqueRequestIdentifier, true)), true)
	assert.equal(wasForwardedToSigner(), true)
})

test('refuses a Gnosis Safe proposal accept when the signer refresh during resolution changes the reviewed owner', async () => {
	const reviewedOwner = recipientAddress
	const selectedOwner = gnosisSafeTestOwnerAddress
	const safeTx = prepareGnosisSafeWithTwoOwners(reviewedOwner, selectedOwner)
	await modules.updateUserAddressBookEntries(() => [createGnosisSafeAddressBookEntry({ safeVersion: '1.4.1' })])
	await modules.updateSafeTransactionStacks(() => [])
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [{
		...makeReviewedTransaction(succeeded, false),
		safeFlow: { kind: 'proposal' as const, state: 'created' as const, safeTransaction: {
			safeAddress: activeAddress,
			safeSignerAddress: reviewedOwner,
			safeVersion: '1.4.1',
			threshold: 2n,
			reviewedSafeState: { version: '1.4.1', nonce: 0n, owners: [reviewedOwner, selectedOwner], threshold: 2n },
			safeTxHash: BigInt(getGnosisSafeTxHash(safeTx)),
			safeTx,
			executionGasLimit: 21_000n,
		} },
	}] })
	const { websiteTabConnections, wasForwardedToSigner, getForwardedSigner } = createSignerConnection()
	const acceptForReviewedOwner = await createAcceptConfirmation()

	assert.equal(await resolveAccept(websiteTabConnections, acceptForReviewedOwner, selectedOwner), false)
	assert.equal(wasForwardedToSigner(), false)
	const refreshed = await getStoredRequest()
	assert.equal(getPendingGnosisSafeProposal(refreshed)?.safeSignerAddress, selectedOwner)
	assert.notEqual(getPopupReviewedResultId(refreshed), acceptForReviewedOwner.data.reviewedResultId)

	assert.equal(await resolveAccept(websiteTabConnections, await createAcceptConfirmation(), selectedOwner), true)
	assert.equal(getForwardedSigner(), addressString(selectedOwner))
})

test('refuses a Gnosis Safe co-signing accept when the signer refresh during resolution changes the reviewed owner', async () => {
	const reviewedOwner = recipientAddress
	const selectedOwner = gnosisSafeTestOwnerAddress
	const safeTx = prepareGnosisSafeWithTwoOwners(reviewedOwner, selectedOwner)
	await modules.updateUserAddressBookEntries(() => [createGnosisSafeAddressBookEntry({ safeVersion: '1.4.1' })])
	await modules.updateSafeTransactionStacks(() => [])
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [] })
	await modules.updateTabState(uniqueRequestIdentifier.requestSocket.tabId, (state) => ({ ...state, signerAccounts: [reviewedOwner], activeSigningAddress: reviewedOwner, signerChain: fakeRpcNetwork.chainId }))
	const { websiteTabConnections, wasForwardedToSigner, getForwardedSigner } = createSignerConnection()
	const signRequest = { method: 'eth_signTypedData_v4' as const, params: [activeAddress, EIP712Message.parse(gnosisSafeTxToTypedDataJson(safeTx))] as const }
	const request = { ...signRequest, interceptorRequest: true as const, usingInterceptorWithoutSigner: false, uniqueRequestIdentifier }
	assert.deepEqual(await modules.openConfirmTransactionDialogForMessage(simulator.ethereum, simulator.tokenPriceService, request, { kind: 'message', parameters: signRequest }, false, activeAddress, pendingTransaction.website, websiteTabConnections), { type: 'doNotReply' })
	const reviewed = await getStoredRequest()
	assert.equal(reviewed.type === 'SignableMessage' ? reviewed.safeMessageCoSignSnapshot?.safeSignerAddress : undefined, reviewedOwner)
	const acceptForReviewedOwner = await createAcceptConfirmation()

	assert.equal(await resolveAccept(websiteTabConnections, acceptForReviewedOwner, selectedOwner), false)
	assert.equal(wasForwardedToSigner(), false)
	const refreshed = await getStoredRequest()
	assert.equal(refreshed.type === 'SignableMessage' ? refreshed.safeMessageCoSignSnapshot?.safeSignerAddress : undefined, selectedOwner)
	assert.notEqual(getPopupReviewedResultId(refreshed), acceptForReviewedOwner.data.reviewedResultId)

	assert.equal(await resolveAccept(websiteTabConnections, await createAcceptConfirmation(), selectedOwner), true)
	assert.equal(getForwardedSigner(), addressString(selectedOwner))
})

test('an identical replacement request instance needs a new reviewed approval', async () => {
	const { websiteTabConnections, wasForwardedToSigner } = createSignerConnection()
	const reviewed = { ...makeReviewedTransaction(succeeded, false), instanceId: 'reviewed instance' }
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [reviewed] })
	const previousAccept = await createAcceptConfirmation()
	const replacement = { ...reviewed, instanceId: 'replacement instance' }
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [replacement] })
	assert.equal(await resolveAccept(websiteTabConnections, previousAccept), false)
	assert.equal(wasForwardedToSigner(), false)
	assert.equal((await getStoredRequest()).instanceId, replacement.instanceId)
	assert.equal(await resolveAccept(websiteTabConnections, await createAcceptConfirmation()), true)
})

})
