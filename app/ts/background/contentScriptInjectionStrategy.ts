import type { StorageTransactionOutcome } from './storageTransactionOutcome.js'
import type { WebsiteTabConnections } from '../types/user-interface-types.js'
import type { WebsiteAccessArray } from '../types/websiteAccessTypes.js'
import { updateContentScriptInjectionStrategyManifestV2, updateContentScriptInjectionStrategyManifestV3 } from '../utils/contentScriptsUpdating.js'
import { reportUnexpectedError } from '../utils/errors.js'
import { Semaphore } from '../utils/semaphore.js'
import { hasSameContentScriptInjectionSitesConfiguration, hasSameContentScriptRegistrationConfiguration, hasSamePageWorldProviderConfiguration, type ContentScriptRegistrationConfiguration } from '../utils/contentScriptInjectionConfiguration.js'
import { getContentScriptInjectionConfiguration } from './contentScriptInjectionConfigurationLoader.js'
import { getConnectedTabIdsToReload, reloadTabs } from './reloadConnectedTabs.js'
import { getMetamaskCompatibilityMode } from './settings.js'

const contentScriptInjectionConfigurationSemaphore = new Semaphore(1)

// True while a stored setting's refresh did not finish: the registration can be behind storage, or missing on MV2, where registrations do not survive a restart, and connected tabs can still run the previous scripts. The next settings update then repairs it, even if that update changes nothing itself.
let hasUnfinishedRefresh = false

type WebsiteAccessUpdateTransaction<Transaction extends StorageTransactionOutcome> = (update: (previousWebsiteAccess: WebsiteAccessArray) => WebsiteAccessArray, afterUpdate: (websiteAccess: WebsiteAccessArray) => Promise<void>) => Promise<Transaction>

type ContentScriptInjectionStrategyRefresh =
	| { readonly configurationSource: 'storage' }
	| { readonly configurationSource: 'updated', readonly configuration: ContentScriptRegistrationConfiguration }

// Callers must hold contentScriptInjectionConfigurationSemaphore, which serializes every registration update.
async function applyContentScriptInjectionStrategy(refresh: ContentScriptInjectionStrategyRefresh) {
	const configuration = refresh.configurationSource === 'storage' ? await getContentScriptInjectionConfiguration() : refresh.configuration
	if (browser.runtime.getManifest().manifest_version === 2) await updateContentScriptInjectionStrategyManifestV2(configuration)
	else await updateContentScriptInjectionStrategyManifestV3(configuration)
	hasUnfinishedRefresh = false
}

// Each exported entry point below is the one place that reports a refresh failure, once and with the code of its context; the scripting layer only throws.
export async function refreshContentScriptInjectionStrategy() {
	await contentScriptInjectionConfigurationSemaphore.execute(async () => {
		try {
			await applyContentScriptInjectionStrategy({ configurationSource: 'storage' })
		} catch (error: unknown) {
			hasUnfinishedRefresh = true
			await reportUnexpectedError(error, { code: 'content_script_registration_failed' })
		}
	})
}

type RefreshFailureHandling = 'rollBackUpdate' | 'reportAndKeepUpdate'

type ContentScriptConfigurationUpdate<Transaction extends StorageTransactionOutcome> =
	| { readonly onRefreshFailure: 'rollBackUpdate', readonly refreshFailureCode: string, readonly runUpdateWithRefresh: (refreshIfChanged: () => Promise<void>) => Promise<Transaction> }
	| { readonly onRefreshFailure: 'reportAndKeepUpdate', readonly refreshFailureCode: string, readonly runUpdate: () => Promise<unknown> }

async function applyConfigurationAndReloadConnectedTabs(websiteTabConnections: WebsiteTabConnections, configuration: ContentScriptRegistrationConfiguration, onRefreshFailure: RefreshFailureHandling) {
	// Rolled-back updates look up tabs before registering so a lookup failure leaves registration untouched; kept updates register first so the persisted change reaches the registration even when optional tab lookup fails.
	if (onRefreshFailure === 'rollBackUpdate') {
		const tabIdsToReload = await getConnectedTabIdsToReload(websiteTabConnections)
		await applyContentScriptInjectionStrategy({ configurationSource: 'updated', configuration })
		await reloadTabs(tabIdsToReload)
		return
	}
	await applyContentScriptInjectionStrategy({ configurationSource: 'updated', configuration })
	await reloadTabs(await getConnectedTabIdsToReload(websiteTabConnections))
}

// Runs after an update has been stored and refreshed, so a repair that fails again is reported without undoing that unrelated update.
async function repairUnfinishedRefresh(websiteTabConnections: WebsiteTabConnections) {
	try {
		await applyConfigurationAndReloadConnectedTabs(websiteTabConnections, await getContentScriptInjectionConfiguration(), 'reportAndKeepUpdate')
		return true
	} catch (error: unknown) {
		hasUnfinishedRefresh = true
		await reportUnexpectedError(error, { code: 'content_script_registration_failed' })
		return false
	}
}

// Reload ownership is an outcome even when refresh/error reporting fails, so callers can finish their own post-commit work without an out-parameter.
export type ContentScriptConfigurationUpdateOutcome<Transaction extends StorageTransactionOutcome = StorageTransactionOutcome> = {
	readonly transaction: Transaction | undefined
	readonly reload: 'not-needed' | 'handled'
	readonly storage: StorageTransactionOutcome['storage']
} & ({ readonly status: 'completed' } | { readonly status: 'failed', readonly error: unknown })

// Refresh failures are reported once here. Update failures and reporting failures are returned explicitly; website-access coordination needs the partial outcome to reconcile persisted permissions.
async function updateContentScriptConfigurationAndReloadTabsIfChanged<Snapshot, Transaction extends StorageTransactionOutcome = StorageTransactionOutcome>(websiteTabConnections: WebsiteTabConnections, readConfigurationBeforeUpdate: () => Promise<Snapshot>, hasSameConfiguration: (before: Snapshot, after: ContentScriptRegistrationConfiguration) => boolean, update: ContentScriptConfigurationUpdate<Transaction>): Promise<ContentScriptConfigurationUpdateOutcome<Transaction>> {
	return await contentScriptInjectionConfigurationSemaphore.execute(async () => {
		let reload: ContentScriptConfigurationUpdateOutcome['reload'] = 'not-needed'
		let storage: ContentScriptConfigurationUpdateOutcome['storage'] = 'not-written'
		let transaction: Transaction | undefined
		try {
			const configurationBeforeUpdate = await readConfigurationBeforeUpdate()
			const refreshErrors = new Set<unknown>()
			const hadUnfinishedRefresh = hasUnfinishedRefresh
			const refreshIfChanged = async () => {
				try {
					const configurationAfterUpdate = await getContentScriptInjectionConfiguration()
					if (hasSameConfiguration(configurationBeforeUpdate, configurationAfterUpdate)) return
					// This layer owns the reload for a changed configuration, including failed attempts and rollback.
					reload = 'handled'
					await applyConfigurationAndReloadConnectedTabs(websiteTabConnections, configurationAfterUpdate, update.onRefreshFailure)
				} catch (error: unknown) {
					refreshErrors.add(error)
					if (update.onRefreshFailure === 'reportAndKeepUpdate') hasUnfinishedRefresh = true
					throw error
				}
			}
			try {
				if (update.onRefreshFailure === 'rollBackUpdate') {
					transaction = await update.runUpdateWithRefresh(refreshIfChanged)
					storage = transaction.storage
					if (storage === 'rollback-failed') hasUnfinishedRefresh = true
					if (transaction.status === 'failed') throw transaction.error
				} else {
					await update.runUpdate()
					storage = 'written'
					await refreshIfChanged()
				}
			} catch (error: unknown) {
				if (!refreshErrors.has(error)) throw error
				await reportUnexpectedError(error, { code: update.refreshFailureCode })
			}
			// A refresh that this update ran has either finished the earlier one too or just failed, so only an update without one repairs it.
			if (hadUnfinishedRefresh && reload === 'not-needed' && refreshErrors.size === 0 && await repairUnfinishedRefresh(websiteTabConnections)) reload = 'handled'
			return { status: 'completed', reload, storage, transaction }
		} catch (error: unknown) {
			return { status: 'failed', reload, storage, error, transaction }
		}
	})
}

export async function tryUpdateContentScriptInjectionSitesAndReloadTabsIfChanged<Transaction extends StorageTransactionOutcome>(websiteTabConnections: WebsiteTabConnections, update: (previousWebsiteAccess: WebsiteAccessArray) => WebsiteAccessArray, transaction: WebsiteAccessUpdateTransaction<Transaction>) {
	return await updateContentScriptConfigurationAndReloadTabsIfChanged(
		websiteTabConnections,
		getContentScriptInjectionConfiguration,
		(before, after) => hasSameContentScriptInjectionSitesConfiguration(before.injectionSites, after.injectionSites),
		{ onRefreshFailure: 'rollBackUpdate', refreshFailureCode: 'website_access_content_script_refresh_failed', runUpdateWithRefresh: async (refreshIfChanged) => await transaction(update, refreshIfChanged) },
	)
}

// The other refresh workflows have no post-commit reconciliation and preserve their throwing API.
function requireCompletedConfigurationUpdate(outcome: ContentScriptConfigurationUpdateOutcome) {
	if (outcome.status === 'failed') throw outcome.error
	return outcome
}

export async function updatePageWorldProviderBootstrapAfterSettingsChange(websiteTabConnections: WebsiteTabConnections, update: () => Promise<unknown>) {
	requireCompletedConfigurationUpdate(await updateContentScriptConfigurationAndReloadTabsIfChanged(
		websiteTabConnections,
		async () => ({ metamaskCompatibilityMode: await getMetamaskCompatibilityMode() }),
		(before, after) => hasSamePageWorldProviderConfiguration(before, after.pageWorldProvider),
		{ onRefreshFailure: 'reportAndKeepUpdate', refreshFailureCode: 'page_world_provider_bootstrap_refresh_failed', runUpdate: update },
	))
}

export async function updateAllContentScriptConfigurationAfterSettingsImport(websiteTabConnections: WebsiteTabConnections, importSettings: () => Promise<unknown>) {
	requireCompletedConfigurationUpdate(await updateContentScriptConfigurationAndReloadTabsIfChanged(
		websiteTabConnections,
		getContentScriptInjectionConfiguration,
		hasSameContentScriptRegistrationConfiguration,
		{ onRefreshFailure: 'reportAndKeepUpdate', refreshFailureCode: 'settings_import_content_script_refresh_failed', runUpdate: importSettings },
	))
}
