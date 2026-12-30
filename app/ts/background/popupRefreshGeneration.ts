import { reportLocalRecoveryAtAsyncBoundary } from '../utils/errorReports.js'
import { claimStorageKeys } from '../utils/ownedStorage.js'
import { browserStorageLocalGet } from '../utils/storageUtils.js'
import { createStoredValueRepository } from '../utils/storedValue.js'

const storage = claimStorageKeys(['popupRefreshGeneration'])

const popupRefreshGenerationRepository = createStoredValueRepository({
	read: async () => (await browserStorageLocalGet('popupRefreshGeneration')).popupRefreshGeneration,
	write: async (popupRefreshGeneration) => { await storage.set({ popupRefreshGeneration }) },
	getDefault: () => 0,
})

let popupRefreshGeneration = 0

const persistPopupRefreshGeneration = (value: number) => {
	reportLocalRecoveryAtAsyncBoundary(async () => {
		await popupRefreshGenerationRepository.set(value)
	}, {
		code: 'popup_refresh_generation_persist_failed',
		message: 'Continuing with the in-memory popup refresh generation.',
		details: { popupRefreshGeneration: value },
	})
}

export const initializePopupRefreshGeneration = async () => {
	const storedGeneration = await popupRefreshGenerationRepository.get()
	popupRefreshGeneration = Math.max(storedGeneration ?? 0, Date.now())
	persistPopupRefreshGeneration(popupRefreshGeneration)
	return popupRefreshGeneration
}

export const bumpPopupRefreshGeneration = () => {
	popupRefreshGeneration = Math.max(popupRefreshGeneration + 1, Date.now())
	persistPopupRefreshGeneration(popupRefreshGeneration)
	return popupRefreshGeneration
}
export const getPopupRefreshGeneration = () => popupRefreshGeneration
