import { createImportSettingsFailureReply, type ImportSettings, type ImportSettingsReply, type SetRpcList } from '../../types/popupSettingsRequests.js'
import type { WebsiteTabConnections } from '../../types/user-interface-types.js'
import { ExportedSettings } from '../../types/exportedSettingsTypes.js'
import { serialize } from '../../types/wire-types.js'
import { isJSON } from '../../utils/json.js'
import { silenceChromeUnCaughtPromise } from '../../utils/requests.js'
import type { SimulationServicesOwner } from '../../simulation/serviceLifecycle.js'
import { getRpcList, setRpcList } from '../storageVariables.js'
import { exportSettingsAndAddressBook, getMetamaskCompatibilityMode, getGnosisSafeAppsCompatibilityMode, getSettingsForConfigurationChange, getUseTabsInsteadOfPopup, changeSimulationMode } from '../settings.js'
import { importSettingsAndAddressBook } from '../settingsImport.js'
import { sendPopupMessageToOpenWindows } from '../backgroundUtils.js'
import { resolveRpcNetworkAfterListChange } from '../../utils/rpcNetworkChange.js'
import { runActiveSettingsTransition } from '../activeSettings.js'
import { updateAllContentScriptConfigurationAfterSettingsImport } from '../contentScriptInjectionStrategy.js'

export async function settingsOpened() {
	const useTabsInsteadOfPopupPromise = silenceChromeUnCaughtPromise(getUseTabsInsteadOfPopup())
	const metamaskCompatibilityModePromise = silenceChromeUnCaughtPromise(getMetamaskCompatibilityMode())
	const safeAppsCompatibilityModePromise = silenceChromeUnCaughtPromise(getGnosisSafeAppsCompatibilityMode())
	const rpcEntriesPromise = silenceChromeUnCaughtPromise(getRpcList())
	const settingsPromise = silenceChromeUnCaughtPromise(getSettingsForConfigurationChange())

	const configuration = await settingsPromise
	await sendPopupMessageToOpenWindows({
		method: 'popup_requestSettingsReply' as const,
		data: {
			useTabsInsteadOfPopup: await useTabsInsteadOfPopupPromise,
			metamaskCompatibilityMode: await metamaskCompatibilityModePromise,
			safeAppsCompatibilityMode: await safeAppsCompatibilityModePromise,
			rpcEntries: await rpcEntriesPromise,
			activeRpcNetwork: configuration.activeRpcNetwork
		}
	})
}

export async function importSettings(settingsData: ImportSettings, websiteTabConnections: WebsiteTabConnections): Promise<ImportSettingsReply> {
	if (!isJSON(settingsData.data.fileContents)) {
		return createImportSettingsFailureReply('Failed to read the file. It is not a valid JSON file.')
	}
	const parsed = ExportedSettings.safeParse(JSON.parse(settingsData.data.fileContents))
	if (!parsed.success) {
		return createImportSettingsFailureReply('Failed to read the file. It is not a valid interceptor settings file')
	}
	try {
		await updateAllContentScriptConfigurationAfterSettingsImport(websiteTabConnections, async () => await importSettingsAndAddressBook(parsed.value))
	} catch (error: unknown) {
		return createImportSettingsFailureReply(error instanceof Error ? error.message : 'Failed to import settings.')
	}
	return { method: 'popup_initiate_export_settings_reply', data: { success: true } }
}

// The popup command boundary owns admission; this workflow shares the active-settings commit and post-commit effects.
export async function importSettingsAndRefresh(simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections, request: ImportSettings, scheduleAddressBookChanged: () => void) {
	let imported = false
	try {
		await runActiveSettingsTransition(simulationServicesOwner, websiteTabConnections, async () => {
			const reply = await importSettings(request, websiteTabConnections)
			imported = reply.data.success
			await sendPopupMessageToOpenWindows(reply)
			return imported
		}, { refreshAlways: true })
	} finally {
		if (imported) scheduleAddressBookChanged()
	}
}

export async function exportSettings() {
	const exportedSettings = await exportSettingsAndAddressBook()
	await sendPopupMessageToOpenWindows({
		method: 'popup_initiate_export_settings',
		data: { fileContents: JSON.stringify(serialize(ExportedSettings, exportedSettings), undefined, 4) }
	})
}

export async function setNewRpcList(simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections, request: SetRpcList) {
	await runActiveSettingsTransition(simulationServicesOwner, websiteTabConnections, async () => {
		const [settings, previousEntries] = await Promise.all([getSettingsForConfigurationChange(), getRpcList()])
		await setRpcList(request.data)
		await sendPopupMessageToOpenWindows({ method: 'popup_update_rpc_list', data: request.data })
		const network = settings.activeRpcNetwork === undefined
			? request.data.find((entry) => entry.primary) ?? request.data[0]
			: resolveRpcNetworkAfterListChange(settings.activeRpcNetwork, previousEntries, request.data)
		// Restoring a usable list resumes grants and updates tab blocks even when the selection is independent of the list.
		if (network === undefined) return settings.rpcConfigurationStatus === 'unavailable' && request.data.length > 0
		await changeSimulationMode({ simulationMode: settings.simulationMode, rpcNetwork: network })
		return true
	}, { updateNetworkMetadata: true })
}
