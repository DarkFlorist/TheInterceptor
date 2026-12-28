import { isSamePendingRequestInstance } from '../utils/pendingRequestIdentity.js'
import { DEFAULT_TAB_CONNECTION } from '../utils/constants.js'
import { Semaphore } from '../utils/semaphore.js'
import type { PendingChainChangeConfirmationPromise, PendingFetchSimulationStackRequestPromise, RpcConnectionStatus, StoredWatchAssetRequest, TabState } from '../types/user-interface-types.js'
import { type PartialIdsOfOpenedTabs, browserStorageLocalGet, browserStorageLocalGet2Result, browserStorageLocalRemove, browserStorageLocalSet, browserStorageLocalSet2, browserStorageLocalSetTogether, getTabStateFromStorage, parseTabStateItems, removeTabStateFromStorage, setTabStateToStorage } from '../utils/storageUtils.js'
import { type EthereumSubscriptionsAndFilters, InterceptorTransactionStack, type StoredCompleteVisualizedSimulation, StoredCompleteVisualizedSimulationCodec, createPassthroughCompleteVisualizedSimulation, toPopupVisualisation } from '../types/visualizer-types.js'
import { browserStorageLocalSafeParseGet } from '../utils/storageUtils.js'
import { DEFAULT_ACTIVE_ADDRESSES } from '../config/defaults.js'
import { type UniqueRequestIdentifier, doesUniqueRequestIdentifiersMatch, getUniqueRequestIdentifierString } from '../utils/requests.js'
import { AddressBookEntry, doAddressBookChainIdsMatch, LegacyErc20TokenEntry, type AddressBookEntries, type ChainIdWithUniversal } from '../types/addressBookTypes.js'
import type { SignerName } from '../types/signerTypes.js'
import * as funtypes from 'funtypes'
import { type PendingRequestInstance, type PendingAccessRequests, PendingTransactionOrSignableMessage } from '../types/accessRequest.js'
import { replaceElementInReadonlyArray } from '../utils/typed-arrays.js'
import { keccak256, namehash, stringToBytes } from '../utils/ethereumPrimitives.js'
import { isValidEnsName } from '../utils/ens.js'
import type { UnexpectedErrorOccured } from '../types/interceptor-reply-messages.js'
import { getLargeStateValue, prepareLargeStateWrite, setLargeStateValue, setLargeStateValues } from '../utils/largeStateStore.js'
import type { InterceptorErrorDiagnostic } from '../types/errorDiagnostics.js'
import { GnosisSafeTransactionStacks } from '../types/gnosisSafeTypes.js'
import { createStoredValueRepository, reportCorruptStoredValue } from '../utils/storedValue.js'
import { isValidErc20Decimals } from '../utils/erc20.js'
import { getAddressBookEntriesForChainIdMorePreciseFirst } from '../utils/addressBook.js'
import { runSettingsStorageTransaction, type StorageWrite } from './settingsStorageTransaction.js'
import { saveTerminalReplyWithState } from './pendingTerminalReplies.js'
import type { InterceptedRequestForward } from '../types/interceptor-messages.js'
import { reportLocalRecovery } from '../utils/errors.js'
import { newAddressBookRevisionStorageWrite } from './addressBookRevision.js'

const idsOfOpenedTabsRepository = createStoredValueRepository({
	read: async () => (await browserStorageLocalGet('idsOfOpenedTabs')).idsOfOpenedTabs,
	write: async (idsOfOpenedTabs) => { await browserStorageLocalSet({ idsOfOpenedTabs }) },
	getDefault: () => ({ settingsView: undefined, addressBook: undefined, websiteAccess: undefined, simulationStack: undefined }),
})

export const getIdsOfOpenedTabs = idsOfOpenedTabsRepository.get
export const setIdsOfOpenedTabs = async (ids: PartialIdsOfOpenedTabs) => { await idsOfOpenedTabsRepository.update((previous) => ({ ...previous, ...ids })) }

// Can be taken while transactionStateSemaphore is held, never the other way around. Callbacks that run under this lock are therefore synchronous: they cannot wait for another lock.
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

const chainChangeConfirmationRepository = createStoredValueRepository<PendingChainChangeConfirmationPromise | undefined>({
	read: async () => (await browserStorageLocalGet('chainChangeConfirmationPromise'))?.chainChangeConfirmationPromise ?? undefined,
	write: async (chainChangeConfirmationPromise) => {
		if (chainChangeConfirmationPromise === undefined) return await browserStorageLocalRemove('chainChangeConfirmationPromise')
		await browserStorageLocalSet({ chainChangeConfirmationPromise })
	},
	getDefault: () => undefined,
})
export const getChainChangeConfirmationPromise = chainChangeConfirmationRepository.get
export const setChainChangeConfirmationPromise = chainChangeConfirmationRepository.set
export async function clearChainChangeConfirmationPromiseIfOwnedBy(uniqueRequestIdentifier: UniqueRequestIdentifier) {
	await chainChangeConfirmationRepository.update((stored) => stored !== undefined && doesUniqueRequestIdentifiersMatch(stored.request.uniqueRequestIdentifier, uniqueRequestIdentifier) ? undefined : stored)
}

const fetchSimulationStackRequestRepository = createStoredValueRepository<PendingFetchSimulationStackRequestPromise | undefined>({
	read: async () => (await browserStorageLocalGet('fetchSimulationStackRequestPromise'))?.fetchSimulationStackRequestPromise ?? undefined,
	write: async (fetchSimulationStackRequestPromise) => {
		if (fetchSimulationStackRequestPromise === undefined) return await browserStorageLocalRemove('fetchSimulationStackRequestPromise')
		await browserStorageLocalSet({ fetchSimulationStackRequestPromise })
	},
	getDefault: () => undefined,
})
export const getFetchSimulationStackRequestPromise = fetchSimulationStackRequestRepository.get
export const setFetchSimulationStackRequestPromise = fetchSimulationStackRequestRepository.set
export async function clearFetchSimulationStackRequestPromiseIfOwnedBy(uniqueRequestIdentifier: UniqueRequestIdentifier) {
	await fetchSimulationStackRequestRepository.update((storedRequest) => storedRequest !== undefined && doesUniqueRequestIdentifiersMatch(storedRequest.uniqueRequestIdentifier, uniqueRequestIdentifier) ? undefined : storedRequest)
}

const watchAssetLock = new Semaphore(1)
const pendingWatchAssetRequestsRepository = createStoredValueRepository<readonly StoredWatchAssetRequest[]>({
	read: async () => (await browserStorageLocalGet('pendingWatchAssetRequests')).pendingWatchAssetRequests,
	write: async (pendingWatchAssetRequests) => { await browserStorageLocalSet({ pendingWatchAssetRequests }) },
	getDefault: () => [],
})
export const getPendingWatchAssetRequests = pendingWatchAssetRequestsRepository.get
export async function updatePendingWatchAssetRequests(update: (requests: readonly StoredWatchAssetRequest[]) => readonly StoredWatchAssetRequest[]) {
	return await watchAssetLock.execute(async () => (await pendingWatchAssetRequestsRepository.update(update)).current)
}

export async function commitWatchedAsset(id: UniqueRequestIdentifier, add: (entries: AddressBookEntries) => AddressBookEntries, refresh: (requests: readonly StoredWatchAssetRequest[], entries: AddressBookEntries) => readonly StoredWatchAssetRequest[]) {
	return await watchAssetLock.execute(async () => await runSettingsStorageTransaction(async () => {
		const requests = await getPendingWatchAssetRequests()
		const remaining = requests.filter((request) => !doesUniqueRequestIdentifiersMatch(request.request.uniqueRequestIdentifier, id))
		if (remaining.length === requests.length) return { writes: [], result: false }
		const entries = add(await getUserAddressBookEntries())
		return { writes: [addressBookEditStorageWrite(entries), { pendingWatchAssetRequests: refresh(remaining, entries) }], result: true }
	}))
}

const popupRefreshGenerationRepository = createStoredValueRepository({
	read: async () => (await browserStorageLocalGet('popupRefreshGeneration')).popupRefreshGeneration,
	write: async (popupRefreshGeneration) => { await browserStorageLocalSet({ popupRefreshGeneration }) },
	getDefault: () => 0,
})
export const getPopupRefreshGeneration = popupRefreshGenerationRepository.get
export const setPopupRefreshGeneration = popupRefreshGenerationRepository.set

// Large-state getters share getLargeStateValue's failure contract: defaults apply only to absent values. Invalid stored data is preserved and rejects the read, except for the rebuildable popup visualisation. Rejections abort updates and reach the owning request/task boundary (e.g. catchAllErrorsAndCall in background-startup.ts), which reports the error; recovery is a later retry, never an empty-state write.
const simulationResultsSemaphore = new Semaphore(1)
// Advanced by every committed write in updateStoredPopupVisualisation, the only writer of the popup visualisation, even when the written state equals the old one. Kept in memory because readers compare it within one background lifetime, and a restart discards both the counter and every in-flight reader.
let popupVisualisationRevision = 0

export async function getStoredPopupVisualisationState(): Promise<StoredCompleteVisualizedSimulation> {
	// The visualisation is derived from the transaction stack, so an unsupported format is replaced by the next refresh instead of blocking every update.
	const stored = await getLargeStateValue('popupVisualisation', StoredCompleteVisualizedSimulationCodec, 'treatAsMissing')
	return { ...(stored ?? createPassthroughCompleteVisualizedSimulation()), recordedVisualisationLookups: stored?.recordedVisualisationLookups }
}

export const getPopupVisualisationForDisplay = async () => toPopupVisualisation(await getStoredPopupVisualisationState())

// Reads the state and its revision under the write lock, so the revision always names the state returned with it.
export async function getStoredPopupVisualisationStateWithRevision() {
	return await simulationResultsSemaphore.execute(async () => ({ visualisation: await getStoredPopupVisualisationState(), revision: popupVisualisationRevision }))
}

export const setStoredPopupVisualisationState = async (newResults: StoredCompleteVisualizedSimulation) => await updateStoredPopupVisualisation(async () => newResults)

// The callback receives the current revision, so a caller can commit only onto the state it read with getStoredPopupVisualisationStateWithRevision.
export async function updateStoredPopupVisualisation(update: (oldResults: StoredCompleteVisualizedSimulation, revision: number) => Promise<StoredCompleteVisualizedSimulation | undefined>) {
	return await simulationResultsSemaphore.execute(async () => {
		const oldResults = await getStoredPopupVisualisationState()
		const newRequests = await update(oldResults, popupVisualisationRevision)
		if (newRequests === undefined || newRequests.simulationId < oldResults.simulationId) return oldResults // do not update state with older state
		const storageValue = newRequests.recordedVisualisationLookups === undefined ? toPopupVisualisation(newRequests) : newRequests
		await setLargeStateValue('popupVisualisation', StoredCompleteVisualizedSimulationCodec, storageValue)
		popupVisualisationRevision += 1
		return newRequests
	})
}

const defaultSignerNameRepository = createStoredValueRepository<SignerName>({
	read: async () => (await browserStorageLocalGet('signerName')).signerName,
	write: async (signerName) => { await browserStorageLocalSet({ signerName }) },
	getDefault: () => 'NoSignerDetected',
})
export const setDefaultSignerName = defaultSignerNameRepository.set
const getDefaultSignerName = defaultSignerNameRepository.get

export async function getTabState(tabId: number) : Promise<TabState> {
	return await getTabStateFromStorage(tabId) ?? {
		tabId,
		website: undefined,
		signerConnected: false,
		signerName: await getDefaultSignerName(),
		signerAccounts: [],
		signerChain: undefined,
		signerAccountError: undefined,
		tabIconDetails: DEFAULT_TAB_CONNECTION,
		activeSigningAddress: undefined
	}
}
export const removeTabState = async(tabId: number) => await removeTabStateFromStorage(tabId)

const getTabAllStateKeys = async () => {
	const allStorage = Object.keys(await browser.storage.local.get())
	return allStorage.filter((entry) => /^tabState_[0-9]+$/.test(entry))
}

export const clearTabStates = async () => await browser.storage.local.remove(await getTabAllStateKeys())
export const getAllTabStates = async () => Object.values(parseTabStateItems(await browser.storage.local.get(await getTabAllStateKeys()))).filter((state): state is TabState => state !== undefined)

const tabStateSemaphore = new Semaphore(1)
export async function updateTabState(tabId: number, updateFunc: (prevState: TabState) => TabState) {
	return await tabStateSemaphore.execute(async () => {
		const previousState = await getTabState(tabId)
		const newState = updateFunc(previousState)
		await setTabStateToStorage(tabId, newState)
		return { previousState, newState }
	})
}

const pendingAccessRequestsRepository = createStoredValueRepository<PendingAccessRequests>({
	read: async () => (await browserStorageLocalGet('pendingInterceptorAccessRequests')).pendingInterceptorAccessRequests,
	write: async (pendingInterceptorAccessRequests) => { await browserStorageLocalSet({ pendingInterceptorAccessRequests }) },
	getDefault: () => [],
})
export const getPendingAccessRequests = pendingAccessRequestsRepository.get
export async function updatePendingAccessRequests(updateFunc: (prevState: PendingAccessRequests) => Promise<PendingAccessRequests>) {
	return await pendingAccessRequestsRepository.update(updateFunc)
}

export async function clearPendingAccessRequests() {
	return (await pendingAccessRequestsRepository.update(() => [])).previous
}

export const saveCurrentTabId = async (tabId: number) => browserStorageLocalSet({ currentTabId: tabId })
export const getCurrentTabId = async () => (await browserStorageLocalGet('currentTabId'))?.currentTabId ?? undefined

const rpcConnectionStatusRepository = createStoredValueRepository<RpcConnectionStatus>({
	read: async () => (await browserStorageLocalGet('rpcConnectionStatus')).rpcConnectionStatus,
	write: async (rpcConnectionStatus) => { await browserStorageLocalSet({ rpcConnectionStatus }) },
	getDefault: () => undefined,
	recover: reportCorruptStoredValue('Connection status'),
})
export const setRpcConnectionStatus = rpcConnectionStatusRepository.set
export const getRpcConnectionStatus = rpcConnectionStatusRepository.get

const subscriptionsLock = new Semaphore(1)
export const getEthereumSubscriptionsAndFilters = async () => (await browserStorageLocalGet('ethereumSubscriptionsAndFilters')).ethereumSubscriptionsAndFilters ?? []

export async function updateEthereumSubscriptionsAndFilters(update: (previous: EthereumSubscriptionsAndFilters) => EthereumSubscriptionsAndFilters) {
	await subscriptionsLock.execute(async () => await browserStorageLocalSet({ ethereumSubscriptionsAndFilters: update(await getEthereumSubscriptionsAndFilters()) }))
}

// Saves the change and the reply that reports it in one storage write, and returns the saved reply.
export async function updateEthereumSubscriptionsAndFiltersWithReply<Reply extends InterceptedRequestForward>(update: (previous: EthereumSubscriptionsAndFilters) => { readonly subscriptions: EthereumSubscriptionsAndFilters, readonly reply: Reply }) {
	return await subscriptionsLock.execute(async () => {
		const { subscriptions, reply } = update(await getEthereumSubscriptionsAndFilters())
		await saveTerminalReplyWithState(reply, { ethereumSubscriptionsAndFilters: subscriptions })
		return reply
	})
}

export const setInterceptorStartSleepingTimestamp = async(interceptorStartSleepingTimestamp: number) => await browserStorageLocalSet({ interceptorStartSleepingTimestamp })

export const getInterceptorStartSleepingTimestamp = async () => (await browserStorageLocalGet('interceptorStartSleepingTimestamp'))?.interceptorStartSleepingTimestamp ?? 0

export function repairLegacyAddressBookEntry(rawEntry: unknown): AddressBookEntry | undefined {
	const parsedEntry = AddressBookEntry.safeParse(rawEntry)
	if (parsedEntry.success) return parsedEntry.value
	const legacyErc20Entry = LegacyErc20TokenEntry.safeParse(rawEntry)
	if (!legacyErc20Entry.success || isValidErc20Decimals(legacyErc20Entry.value.decimals)) return undefined
	const { decimals: _decimals, symbol: _symbol, type: _type, ...contractFields } = legacyErc20Entry.value
	return { ...contractFields, type: 'contract' }
}

export function repairLegacyAddressBookEntries(rawEntries: unknown): AddressBookEntries | undefined {
	if (!Array.isArray(rawEntries)) return undefined
	const repairedEntries = rawEntries.map(repairLegacyAddressBookEntry)
	if (repairedEntries.some((entry) => entry === undefined)) return undefined
	return repairedEntries.filter((entry): entry is AddressBookEntry => entry !== undefined)
}

export async function getUserAddressBookEntries(): Promise<AddressBookEntries> {
	const { userAddressBookEntriesV3: rawEntries } = await browser.storage.local.get('userAddressBookEntriesV3')
	const parsedEntries = await browserStorageLocalSafeParseGet('userAddressBookEntriesV3')
	if (parsedEntries?.userAddressBookEntriesV3 !== undefined) return parsedEntries.userAddressBookEntriesV3
	if (rawEntries === undefined) return DEFAULT_ACTIVE_ADDRESSES
	const repairedEntries = repairLegacyAddressBookEntries(rawEntries)
	if (repairedEntries !== undefined) {
		await browserStorageLocalSet({ userAddressBookEntriesV3: repairedEntries })
		return repairedEntries
	}
	console.warn('userAddressBookEntriesV3 was corrupt:')
	console.warn(rawEntries)
	await browserStorageLocalSet({ userAddressBookEntriesV3: DEFAULT_ACTIVE_ADDRESSES })
	return DEFAULT_ACTIVE_ADDRESSES
}
export const getUserAddressBookEntriesForChainId = async (chainId: ChainIdWithUniversal) => (await getUserAddressBookEntries()).filter((entry) => entry.chainId === chainId || (entry.chainId === undefined && chainId === 1n) || entry.chainId === 'AllChains')
export const getUserAddressBookEntriesForChainIdMorePreciseFirst = async (chainId: ChainIdWithUniversal) => getAddressBookEntriesForChainIdMorePreciseFirst(await getUserAddressBookEntries(), chainId)

// A write that changes which entries are stored is one of the following two, so its caller has to say whether stored results need relabelling. Repairs that only bring stored entries into a readable form are not changes in this sense.
export const addressBookEditStorageWrite = (userAddressBookEntriesV3: AddressBookEntries): StorageWrite => ({ userAddressBookEntriesV3, ...newAddressBookRevisionStorageWrite() })

// Keeps the revision, because no publication follows a cached on-chain lookup: the simulation that looked the address up already carries the name in its own result. A new revision would make the next startup resume a publication that was never interrupted.
const addressBookLookupCacheStorageWrite = (userAddressBookEntriesV3: AddressBookEntries): StorageWrite => ({ userAddressBookEntriesV3 })

export async function updateUserAddressBookEntries(updateFunc: (prevState: AddressBookEntries) => AddressBookEntries) {
	await runSettingsStorageTransaction(async () => ({ writes: [addressBookEditStorageWrite(updateFunc(await getUserAddressBookEntries()))], result: undefined }))
}

// Empty the migration source in the destination commit so a crash before removing the old key cannot replay old labels over subsequent edits.
export async function commitAddressBookMigration(source: 'v1' | 'v2', updateFunc: (prevState: AddressBookEntries) => AddressBookEntries) {
	await runSettingsStorageTransaction(async () => {
		if (source === 'v2') return { writes: [{ ...addressBookEditStorageWrite(updateFunc(await getUserAddressBookEntries())), userAddressBookEntriesV2: [] }], result: undefined }
		const entries = (await browserStorageLocalGet('userAddressBookEntriesV2')).userAddressBookEntriesV2 ?? DEFAULT_ACTIVE_ADDRESSES
		return { writes: [{ userAddressBookEntries: [], userAddressBookEntriesV2: updateFunc(entries) }], result: undefined }
	})
}

export async function addUserAddressBookEntryIfItDoesNotExist(newEntry: AddressBookEntry) {
	await runSettingsStorageTransaction(async () => {
		const entries = await getUserAddressBookEntries()
		const existingEntry = entries.find((entry) => entry.address === newEntry.address && doAddressBookChainIdsMatch(entry.chainId, newEntry.chainId))
		return { writes: existingEntry === undefined ? [addressBookLookupCacheStorageWrite(entries.concat(newEntry))] : [], result: undefined }
	})
}

export async function setLatestUnexpectedError(latestUnexpectedError: UnexpectedErrorOccured | undefined) {
	if (latestUnexpectedError === undefined) return await browserStorageLocalRemove('latestUnexpectedError')
	return await browserStorageLocalSet({ latestUnexpectedError })
}

export async function getLatestUnexpectedError(): Promise<UnexpectedErrorOccured | undefined> {
	const { latestUnexpectedError: rawError } = await browser.storage.local.get('latestUnexpectedError')
	const parsedError = await browserStorageLocalSafeParseGet('latestUnexpectedError')
	if (parsedError?.latestUnexpectedError !== undefined) return parsedError.latestUnexpectedError
	if (rawError === undefined) return undefined
	console.warn('latestUnexpectedError was corrupt:')
	console.warn(rawError)
	await browserStorageLocalRemove('latestUnexpectedError')
	return undefined
}

const MAX_INTERCEPTOR_ERROR_DIAGNOSTICS = 50
const interceptorErrorDiagnosticsSemaphore = new Semaphore(1)

export async function getInterceptorErrorDiagnostics(): Promise<readonly InterceptorErrorDiagnostic[]> {
	try {
		return (await browserStorageLocalGet('interceptorErrorDiagnostics'))?.interceptorErrorDiagnostics ?? []
	} catch (error) {
		console.warn('interceptorErrorDiagnostics were corrupt:')
		console.warn(error)
		await browserStorageLocalRemove('interceptorErrorDiagnostics')
		return []
	}
}

export async function appendInterceptorErrorDiagnostic(diagnostic: InterceptorErrorDiagnostic) {
	await interceptorErrorDiagnosticsSemaphore.execute(async () => {
		const diagnostics = await getInterceptorErrorDiagnostics()
		await browserStorageLocalSet({
			interceptorErrorDiagnostics: [...diagnostics, diagnostic].slice(-MAX_INTERCEPTOR_ERROR_DIAGNOSTICS),
		})
	})
}

export async function clearInterceptorErrorDiagnostics() {
	await browserStorageLocalRemove('interceptorErrorDiagnostics')
}

export const getEnsNodeHashes = async () => (await browserStorageLocalGet('ensNameHashes'))?.ensNameHashes ?? []

const ensNodeHashesSemaphore = new Semaphore(1)
export async function addEnsNodeHash(name: string) {
	if (!isValidEnsName(name)) return
	const entry = { name, nameHash: BigInt(namehash(name)) }
	await ensNodeHashesSemaphore.execute(async () => {
		const oldEntries = await getEnsNodeHashes() || []
		if (oldEntries.find((old) => old.nameHash === entry.nameHash)) return
		return await browserStorageLocalSet({ ensNameHashes: [...oldEntries, entry] })
	})
}

export const getEnsLabelHashes = async () => (await browserStorageLocalGet('ensLabelHashes'))?.ensLabelHashes ?? []

const ensLabelHashesSemaphore = new Semaphore(1)
export async function addEnsLabelHash(label: string) {
	const entry = { label, labelHash: BigInt(keccak256(stringToBytes(label))) }
	await ensLabelHashesSemaphore.execute(async () => {
		const oldEntries = await getEnsLabelHashes() || []
		if (oldEntries.find((old) => old.labelHash === entry.labelHash)) return
		return await browserStorageLocalSet({ ensLabelHashes: [...oldEntries, entry] })
	})
}

// Taken before pendingTransactionsSemaphore when both are needed; see there.
const transactionStateSemaphore = new Semaphore(1)

// Receipt and operation share the same IndexedDB transaction (or local fallback). Retain only receipts that can still be needed by a pending request.
const ConfirmationReceipts = funtypes.Record(funtypes.String, funtypes.String)
type StackConfirmation = { readonly instance: PendingRequestInstance, readonly result: string }
export type ConfirmationReceiptLookup = { readonly status: 'missing' | 'unreadable' } | { readonly status: 'found', readonly result: string }
const receiptKey = (instance: PendingRequestInstance) => JSON.stringify([instance.instanceId, getUniqueRequestIdentifierString(instance.uniqueRequestIdentifier)])
const readReceipts = async () => await getLargeStateValue('confirmationReceipts', ConfirmationReceipts) ?? {}

// Receipts live in the large state store, whose outage must not keep a request from being closed. Only the lookup is guarded, so every caught error means that the receipt could not be read.
export async function lookUpConfirmationReceipt(instance: PendingRequestInstance): Promise<ConfirmationReceiptLookup> {
	try {
		const result = (await readReceipts())[receiptKey(instance)]
		return result === undefined ? { status: 'missing' } : { status: 'found', result }
	} catch (error) {
		await reportLocalRecovery(error, { code: 'confirmation_receipt_unreadable', message: 'Could not check whether a pending request was already added to the simulation.' })
		return { status: 'unreadable' }
	}
}

type StackWrites = readonly ReturnType<typeof prepareLargeStateWrite>[]
type CommitStackWrites = (writes: StackWrites) => Promise<void>

// Holds the pending lock, so the request cannot be closed as denied between the check and the commit.
const commitWithConfirmationReceipt = ({ instance, result }: StackConfirmation): CommitStackWrites => async (writes) => {
	await pendingTransactionsSemaphore.execute(async () => {
		const pending = await readPendingTransactionsAndMessagesWithRecovery()
		const keys = new Set(pending.map(receiptKey))
		const key = receiptKey(instance)
		if (!keys.has(key)) throw new Error('Confirmation closed before stack commit.')
		const previous = await readReceipts()
		if (previous[key] !== undefined) return
		const retained = Object.fromEntries(Object.entries(previous).filter(([id]) => keys.has(id)))
		await setLargeStateValues([...writes, prepareLargeStateWrite('confirmationReceipts', ConfirmationReceipts, { ...retained, [key]: result })])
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
