import { browserStorageLocalGet, browserStorageLocalSet } from '../utils/storageUtils.js'
import type { SimulationServicesOwner } from '../simulation/serviceLifecycle.js'
import type { RpcNetwork } from '../types/rpc.js'
import { backgroundTaskSupervisor } from './backgroundTasks.js'
import { sendPopupMessageToOpenWindows } from './backgroundUtils.js'
import { relabelPopupVisualisation } from './popupVisualisationUpdater.js'
import { isExpectedInfrastructureError, reportLocalRecovery } from '../utils/errors.js'

// Popup command boundaries bind the live network once per mutation. The callback reads it when the write has committed.
export function createAddressBookChangePublisher(owner: SimulationServicesOwner): () => void {
	return () => scheduleAddressBookChangePublication(owner.getCurrent().ethereum.getRpcEntry())
}

// Call after persistence. The supervisor owns the notification and replay so the edit reply need not wait for popup listeners.
export async function resumeAddressBookPublication(rpcNetwork: RpcNetwork) {
	const { addressBookRevision, publishedAddressBookRevision } = await browserStorageLocalGet(['addressBookRevision', 'publishedAddressBookRevision'])
	if (addressBookRevision === undefined || addressBookRevision === publishedAddressBookRevision) return
	scheduleAddressBookChangePublication(rpcNetwork)
	await reportLocalRecovery(new Error('Unpublished address book revision'), { code: 'visualisation_metadata_revision_behind', message: 'Resuming an interrupted address book refresh.' })
}

export function scheduleAddressBookChangePublication(rpcNetwork: RpcNetwork): void {
	backgroundTaskSupervisor.start({ source: 'address_book_change_publication' }, async () => {
		await sendPopupMessageToOpenWindows({ method: 'popup_addressBookEntriesChanged' })
		const { addressBookRevision } = await browserStorageLocalGet('addressBookRevision')
		try {
			await relabelPopupVisualisation(rpcNetwork)
			if (addressBookRevision !== undefined) await browserStorageLocalSet({ publishedAddressBookRevision: addressBookRevision })
		} catch (error) {
			if (!isExpectedInfrastructureError(error)) throw error
		} finally {
			await sendPopupMessageToOpenWindows({ method: 'popup_simulationsRelabelled' })
		}
	})
}
