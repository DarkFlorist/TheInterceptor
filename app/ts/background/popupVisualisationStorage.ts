import { type StoredCompleteVisualizedSimulation, StoredCompleteVisualizedSimulationCodec, createPassthroughCompleteVisualizedSimulation, toPopupVisualisation } from '../types/visualizer-types.js'
import { getLargeStateValue, setLargeStateValue } from '../utils/largeStateStore.js'
import { Semaphore } from '../utils/semaphore.js'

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
