import * as funtypes from 'funtypes'
import { type PendingRequestInstance, PendingTransactionOrSignableMessage } from '../types/accessRequest.js'
import { GnosisSafeTransactionStacks } from '../types/gnosisSafeTypes.js'
import type { InterceptedRequestForward } from '../types/interceptor-messages.js'
import { InterceptorTransactionStack } from '../types/visualizer-types.js'
import { reportLocalRecovery } from '../utils/errorReports.js'
import { getLargeStateValue, prepareLargeStateWrite, setLargeStateValues } from '../utils/largeStateStore.js'
import { getPendingRequestInstanceKey, isSamePendingRequestInstance } from '../utils/pendingRequestIdentity.js'
import { type UniqueRequestIdentifier, doesUniqueRequestIdentifiersMatch } from '../utils/requests.js'
import { Semaphore } from '../utils/semaphore.js'
import { browserStorageLocalGet2Result, browserStorageLocalSet2, browserStorageLocalSetTogether } from '../utils/storageUtils.js'
import { replaceElementInReadonlyArray } from '../utils/typed-arrays.js'
import { saveTerminalReplyWithState } from './pendingTerminalReplies.js'

// Lock order: transactionStateSemaphore, pendingTransactionsSemaphore, then the locks inside largeStateStore.ts and pendingTerminalReplies.ts. Those two are private to their modules, which take none of the others while holding them, so they always come last. Only this module takes the first two, and the callbacks it accepts from callers are synchronous, so no caller can take a lock out of order. A request is checked and concluded under the pending lock even though that reads its receipt, because it could otherwise be reported as denied after it was added to the stack.
const pendingTransactionsSemaphore = new Semaphore(1)
async function readPendingTransactionsAndMessages() {
	const result = await browserStorageLocalGet2Result('pendingTransactionsAndMessages')
	if (!result.success) return result
	return { success: true as const, value: result.value.pendingTransactionsAndMessages ?? [] }
}

async function readPendingTransactionsAndMessagesWithRecovery(): Promise<readonly PendingTransactionOrSignableMessage[]> {
	const result = await readPendingTransactionsAndMessages()
	if (result.success) return result.value
	const { pendingTransactionsAndMessages: raw } = result.storedItems
	const recovered: PendingTransactionOrSignableMessage[] = []
	const unsupported: unknown[] = []
	for (const item of Array.isArray(raw) ? raw : [raw]) {
		const parsed = PendingTransactionOrSignableMessage.safeParse(item)
		if (parsed.success) recovered.push(parsed.value)
		else unsupported.push(item)
	}
	console.warn('Quarantined unsupported pending requests', unsupported.length)
	// One write, so a restart cannot copy the same unreadable requests again.
	await browserStorageLocalSetTogether({ pendingTransactionsAndMessages: recovered }, { kind: 'unsupportedPendingRequests', entries: unsupported })
	return recovered
}

export async function getPendingTransactionsAndMessages(): Promise<readonly PendingTransactionOrSignableMessage[]> {
	const result = await readPendingTransactionsAndMessages()
	if (result.success) return result.value
	return await pendingTransactionsSemaphore.execute(readPendingTransactionsAndMessagesWithRecovery)
}

export const clearPendingTransactions = async () => await updatePendingTransactionOrMessages(() => [])
async function updatePendingTransactionOrMessages(update: (pendingTransactionsOrMessages: readonly PendingTransactionOrSignableMessage[]) => readonly PendingTransactionOrSignableMessage[]) {
	return await pendingTransactionsSemaphore.execute(async () => {
		const pendingTransactionsAndMessages = update(await readPendingTransactionsAndMessagesWithRecovery())
		await browserStorageLocalSet2({ pendingTransactionsAndMessages })
	})
}

// For signer replies, which name only the request id. The wallet answers over the page's own connection, so the page owns that channel and could forge a reply for any of its ids; this is no defence against the page itself. It does make sure a reply only reaches the request under that id once it was forwarded to the signer, never a newer request under a reused id that the user has not approved. Work that read a pending request and writes back uses updatePendingTransactionOrMessageInstance.
export async function updatePendingRequestWaitingForSigner(uniqueRequestIdentifier: UniqueRequestIdentifier, update: (pendingTransactionOrMessage: PendingTransactionOrSignableMessage) => PendingTransactionOrSignableMessage | undefined) {
	await updatePendingTransactionOrMessages((pendingTransactionsOrMessages) => {
		const match = pendingTransactionsOrMessages.findIndex((pending) => doesUniqueRequestIdentifiersMatch(pending.uniqueRequestIdentifier, uniqueRequestIdentifier))
		if (match < 0) return pendingTransactionsOrMessages
		const found = pendingTransactionsOrMessages[match]
		if (found === undefined || found.approvalStatus.status !== 'WaitingForSigner') return pendingTransactionsOrMessages
		const updated = update(found)
		if (updated === undefined) return pendingTransactionsOrMessages
		return replaceElementInReadonlyArray(pendingTransactionsOrMessages, match, updated)
	})
}

// Updates only the pending request instance that was read earlier, so work that awaited in between never stores into a different request the page sent under the same request id. Returns whether that instance is still pending.
export async function updatePendingTransactionOrMessageInstance(instance: PendingRequestInstance, update: (pendingTransactionOrMessage: PendingTransactionOrSignableMessage) => PendingTransactionOrSignableMessage | undefined) {
	let instanceIsPending = false
	await updatePendingTransactionOrMessages((pendingTransactionsOrMessages) => {
		const match = pendingTransactionsOrMessages.findIndex((pending) => isSamePendingRequestInstance(pending, instance))
		if (match < 0) return pendingTransactionsOrMessages
		const found = pendingTransactionsOrMessages[match]
		if (found === undefined) return pendingTransactionsOrMessages
		instanceIsPending = true
		const updated = update(found)
		if (updated === undefined) return pendingTransactionsOrMessages
		return replaceElementInReadonlyArray(pendingTransactionsOrMessages, match, updated)
	})
	return instanceIsPending
}

// A receipt records the result of a confirmed request. It is saved in the same transaction as the operation the request added to the simulation, so it tells whether that operation was added.
const ConfirmationReceipts = funtypes.Record(funtypes.String, funtypes.String)
export type ConfirmationReceiptLookup = { readonly status: 'missing' | 'unreadable' } | { readonly status: 'found', readonly result: string }

// Receipts live in the large state store, whose outage must not keep a request from being closed. Only the lookup is guarded, so every caught error means that the receipt could not be read.
export async function lookUpConfirmationReceipt(instance: PendingRequestInstance): Promise<ConfirmationReceiptLookup> {
	try {
		const result = (await getLargeStateValue('confirmationReceipts', ConfirmationReceipts))?.[getPendingRequestInstanceKey(instance)]
		return result === undefined ? { status: 'missing' } : { status: 'found', result }
	} catch (error) {
		await reportLocalRecovery(error, { code: 'confirmation_receipt_unreadable', message: 'Could not check whether a pending request was already added to the simulation.' })
		return { status: 'unreadable' }
	}
}

// Returns undefined when the request already has a receipt. Only receipts that a pending request can still need are kept. The caller holds the pending requests' lock until the write is saved.
async function prepareConfirmationReceiptWrite(instance: PendingRequestInstance, result: string, pending: readonly PendingRequestInstance[]) {
	// Receipts in an unsupported format are replaced by this write, because rejecting them would block every later confirmation.
	const receipts = await getLargeStateValue('confirmationReceipts', ConfirmationReceipts, 'treatAsMissing') ?? {}
	const key = getPendingRequestInstanceKey(instance)
	if (receipts[key] !== undefined) return undefined
	const pendingKeys = new Set(pending.map(getPendingRequestInstanceKey))
	const retained = Object.fromEntries(Object.entries(receipts).filter(([id]) => pendingKeys.has(id)))
	return prepareLargeStateWrite('confirmationReceipts', ConfirmationReceipts, { ...retained, [key]: result })
}

// Removes the pending request and saves its reply in one storage write. Returns the saved reply, or undefined when the instance is no longer pending.
export async function finishPendingRequestInstance<Reply extends InterceptedRequestForward>(instance: PendingRequestInstance, createReply: (request: PendingTransactionOrSignableMessage, receipt: ConfirmationReceiptLookup) => Reply) {
	return await pendingTransactionsSemaphore.execute(async () => {
		const pending = await readPendingTransactionsAndMessagesWithRecovery()
		const request = pending.find((other) => isSamePendingRequestInstance(other, instance))
		if (request === undefined) return undefined
		const reply = createReply(request, await lookUpConfirmationReceipt(request))
		await saveTerminalReplyWithState(reply, { pendingTransactionsAndMessages: pending.filter((other) => other !== request) })
		return reply
	})
}

export async function appendPendingTransactionOrMessage(pendingTransactionOrMessage: PendingTransactionOrSignableMessage) {
	await updatePendingTransactionOrMessages((pendingTransactionsOrMessages) => [...pendingTransactionsOrMessages, pendingTransactionOrMessage])
}

// Removes only the instance read by the caller, so an awaited rejection or terminal-reply write cannot delete a replacement under the same page request id.
export async function removePendingTransactionOrMessage(instance: PendingRequestInstance) {
	await updatePendingTransactionOrMessages((pending) => pending.filter((request) => !isSamePendingRequestInstance(request, instance)))
}

// Large-state getters share getLargeStateValue's failure contract: defaults apply only to absent values. Invalid stored data is preserved and rejects the read, except for the rebuildable popup visualisation. Rejections abort updates and reach the owning request/task boundary (e.g. catchAllErrorsAndCall in background-startup.ts), which reports the error; recovery is a later retry, never an empty-state write.
// See pendingTransactionsSemaphore for the lock order.
const transactionStateSemaphore = new Semaphore(1)

type StackConfirmation = { readonly instance: PendingRequestInstance, readonly result: string }
type StackWrites = readonly ReturnType<typeof prepareLargeStateWrite>[]
type CommitStackWrites = (writes: StackWrites) => Promise<void>

// Holds the pending lock, so the request cannot be closed as denied between the check and the commit.
const commitWithConfirmationReceipt = ({ instance, result }: StackConfirmation): CommitStackWrites => async (writes) => {
	await pendingTransactionsSemaphore.execute(async () => {
		const pending = await readPendingTransactionsAndMessagesWithRecovery()
		if (!pending.some((request) => isSamePendingRequestInstance(request, instance))) throw new Error('Confirmation closed before stack commit.')
		const receiptWrite = await prepareConfirmationReceiptWrite(instance, result, pending)
		// The operation is already on the stack when its receipt exists.
		if (receiptWrite === undefined) return
		await setLargeStateValues([...writes, receiptWrite])
	})
}
export const getInterceptorTransactionStack = async () => await getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack) ?? { operations: [] }
async function changeInterceptorTransactionStack(updateFunc: (prevStack: InterceptorTransactionStack) => InterceptorTransactionStack, commit: CommitStackWrites) {
	return await transactionStateSemaphore.execute(async () => {
		const prevStack = await getInterceptorTransactionStack()
		const interceptorTransactionStack = updateFunc(prevStack)
		assertUniqueInterceptorTransactionIds(interceptorTransactionStack)
		await commit([prepareLargeStateWrite('interceptorTransactionStack', InterceptorTransactionStack, interceptorTransactionStack)])
		return interceptorTransactionStack
	})
}
export const updateInterceptorTransactionStack = async (updateFunc: (prevStack: InterceptorTransactionStack) => InterceptorTransactionStack) => await changeInterceptorTransactionStack(updateFunc, setLargeStateValues)
// Saves the stack together with a receipt of the confirmed request's result. Throws without saving anything when the request is no longer pending.
export const confirmRequestIntoInterceptorTransactionStack = async (confirmation: StackConfirmation, updateFunc: (prevStack: InterceptorTransactionStack) => InterceptorTransactionStack) => await changeInterceptorTransactionStack(updateFunc, commitWithConfirmationReceipt(confirmation))

export const getGnosisSafeTransactionStacks = async () => await getLargeStateValue('safeTransactionStacks', GnosisSafeTransactionStacks) ?? []

function assertUniqueInterceptorTransactionIds(interceptorTransactionStack: InterceptorTransactionStack) {
	const ids = interceptorTransactionStack.operations
		.map((operation) => operation.type === 'Transaction' ? operation.preSimulationTransaction.transactionIdentifier : undefined)
		.filter((identifier): identifier is bigint => identifier !== undefined)
	if (new Set(ids).size !== ids.length) throw new Error('duplicated IDs')
}

type TransactionState = {
	readonly interceptorTransactionStack: InterceptorTransactionStack
	readonly safeTransactionStacks: GnosisSafeTransactionStacks
}

async function readTransactionState(): Promise<TransactionState> {
	return { interceptorTransactionStack: await getInterceptorTransactionStack(), safeTransactionStacks: await getGnosisSafeTransactionStacks() }
}

// Capture related stores under the same lock as proposal creation, import and removal.
export const getTransactionStateSnapshot = async () => await transactionStateSemaphore.execute(readTransactionState)

type TransactionStateUpdate<Result> = { readonly commit: false, readonly result: Result } | { readonly commit: true, readonly state: TransactionState, readonly result: Result }

async function changeTransactionState<Result>(updateFunc: (previousState: TransactionState) => TransactionStateUpdate<Result>, commit: CommitStackWrites): Promise<Result> {
	return await transactionStateSemaphore.execute(async () => {
		const previousState = await readTransactionState()
		const update = updateFunc(previousState)
		if (!update.commit) return update.result
		const updatedState = update.state
		assertUniqueInterceptorTransactionIds(updatedState.interceptorTransactionStack)
		await commit([
			prepareLargeStateWrite('interceptorTransactionStack', InterceptorTransactionStack, updatedState.interceptorTransactionStack),
			prepareLargeStateWrite('safeTransactionStacks', GnosisSafeTransactionStacks, updatedState.safeTransactionStacks),
		])
		return update.result
	})
}

const alwaysCommit = (updateFunc: (previousState: TransactionState) => TransactionState) => (previousState: TransactionState) => {
	const state = updateFunc(previousState)
	return { commit: true as const, state, result: state }
}

export const updateTransactionStateWithResult = async <Result>(updateFunc: (previousState: TransactionState) => TransactionStateUpdate<Result>) => await changeTransactionState(updateFunc, setLargeStateValues)
export const updateTransactionState = async (updateFunc: (previousState: TransactionState) => TransactionState) => await changeTransactionState(alwaysCommit(updateFunc), setLargeStateValues)
// The same guarantees as confirmRequestIntoInterceptorTransactionStack.
export const confirmRequestIntoTransactionState = async (confirmation: StackConfirmation, updateFunc: (previousState: TransactionState) => TransactionState) => await changeTransactionState(alwaysCommit(updateFunc), commitWithConfirmationReceipt(confirmation))
