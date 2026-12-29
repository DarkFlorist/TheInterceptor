import type { PendingAccessRequests } from '../types/accessRequest.js'
import type { AddressBookEntries } from '../types/addressBookTypes.js'
import type { PendingChainChangeConfirmationPromise, PendingFetchSimulationStackRequestPromise, StoredWatchAssetRequest } from '../types/user-interface-types.js'
import { type UniqueRequestIdentifier, doesUniqueRequestIdentifiersMatch } from '../utils/requests.js'
import { Semaphore } from '../utils/semaphore.js'
import { claimStorageKeys } from '../utils/ownedStorage.js'
import { browserStorageLocalGet } from '../utils/storageUtils.js'
import { createStoredValueRepository } from '../utils/storedValue.js'
import { addressBookEditStorageWrite, getUserAddressBookEntries } from './addressBookStorage.js'
import { runSettingsStorageTransaction } from './settingsStorageTransaction.js'

const storage = claimStorageKeys(['chainChangeConfirmationPromise', 'fetchSimulationStackRequestPromise', 'pendingInterceptorAccessRequests', 'pendingWatchAssetRequests'])

const chainChangeConfirmationRepository = createStoredValueRepository<PendingChainChangeConfirmationPromise | undefined>({
	read: async () => (await browserStorageLocalGet('chainChangeConfirmationPromise'))?.chainChangeConfirmationPromise ?? undefined,
	write: async (chainChangeConfirmationPromise) => {
		if (chainChangeConfirmationPromise === undefined) return await storage.remove('chainChangeConfirmationPromise')
		await storage.set({ chainChangeConfirmationPromise })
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
		if (fetchSimulationStackRequestPromise === undefined) return await storage.remove('fetchSimulationStackRequestPromise')
		await storage.set({ fetchSimulationStackRequestPromise })
	},
	getDefault: () => undefined,
})
export const getFetchSimulationStackRequestPromise = fetchSimulationStackRequestRepository.get
export const setFetchSimulationStackRequestPromise = fetchSimulationStackRequestRepository.set
export async function clearFetchSimulationStackRequestPromiseIfOwnedBy(uniqueRequestIdentifier: UniqueRequestIdentifier) {
	await fetchSimulationStackRequestRepository.update((storedRequest) => storedRequest !== undefined && doesUniqueRequestIdentifiersMatch(storedRequest.uniqueRequestIdentifier, uniqueRequestIdentifier) ? undefined : storedRequest)
}

const pendingAccessRequestsRepository = createStoredValueRepository<PendingAccessRequests>({
	read: async () => (await browserStorageLocalGet('pendingInterceptorAccessRequests')).pendingInterceptorAccessRequests,
	write: async (pendingInterceptorAccessRequests) => { await storage.set({ pendingInterceptorAccessRequests }) },
	getDefault: () => [],
})
export const getPendingAccessRequests = pendingAccessRequestsRepository.get
export async function updatePendingAccessRequests(updateFunc: (prevState: PendingAccessRequests) => Promise<PendingAccessRequests>) {
	return await pendingAccessRequestsRepository.update(updateFunc)
}

export async function clearPendingAccessRequests() {
	return (await pendingAccessRequestsRepository.update(() => [])).previous
}

const watchAssetLock = new Semaphore(1)
const pendingWatchAssetRequestsRepository = createStoredValueRepository<readonly StoredWatchAssetRequest[]>({
	read: async () => (await browserStorageLocalGet('pendingWatchAssetRequests')).pendingWatchAssetRequests,
	write: async (pendingWatchAssetRequests) => { await storage.set({ pendingWatchAssetRequests }) },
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
		return { writes: [addressBookEditStorageWrite(entries), storage.prepare({ pendingWatchAssetRequests: refresh(remaining, entries) })], result: true }
	}))
}
