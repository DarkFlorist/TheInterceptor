import type { WebsiteTabConnections } from '../types/user-interface-types.js'
import { getErrorMessage, reportUnexpectedError } from '../utils/errors.js'
import { checkAndThrowRuntimeLastError } from '../utils/requests.js'
import { getLastKnownCurrentTabId, isExtensionPageUrl } from './currentTab.js'

const isMissingTabReloadError = (error: unknown) => {
	const message = getErrorMessage(error)
	return message !== undefined && (message.startsWith('No tab with id') || message.includes('Invalid tab ID'))
}

// A tab that shows one of the Interceptor's own pages can still have a website connection: Chrome prerenders a hidden page in a new tab, and our content script connects from it. Reloading that tab would interrupt the page the user is changing settings on.
async function getTabIdsShowingExtensionPages() {
	const tabs = await browser.tabs.query({})
	return new Set(tabs.flatMap(({ id, url }) => id !== undefined && url !== undefined && isExtensionPageUrl(url) ? [id] : []))
}

export async function getConnectedTabIdsToReload(websiteTabConnections: WebsiteTabConnections) {
	const tabIdsToRefresh = Array.from(websiteTabConnections.keys())
	const currentTabId = await getLastKnownCurrentTabId()
	const withCurrentTabId = currentTabId === undefined ? tabIdsToRefresh : [...tabIdsToRefresh, currentTabId]
	const extensionPageTabIds = await getTabIdsShowingExtensionPages()
	return [...new Set(withCurrentTabId)].filter((tabId) => !extensionPageTabIds.has(tabId))
}

export async function reloadTabs(tabIds: readonly number[]) {
	for (const tabId of tabIds) {
		try {
			await browser.tabs.reload(tabId)
			checkAndThrowRuntimeLastError()
		} catch (error) {
			if (isMissingTabReloadError(error)) continue
			await reportUnexpectedError(error, { code: 'connected_tab_reload_failed' })
		}
	}
}

export async function reloadConnectedTabs(websiteTabConnections: WebsiteTabConnections) {
	await reloadTabs(await getConnectedTabIdsToReload(websiteTabConnections))
}
