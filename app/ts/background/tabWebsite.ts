import type { TabState } from '../types/user-interface-types.js'
import type { Website } from '../types/websiteAccessTypes.js'
import { DEFAULT_TAB_CONNECTION, ICON_NOT_ACTIVE } from '../utils/constants.js'
import { modifyObject } from '../utils/typescript.js'
import { retrieveWebsiteDetails } from './iconHandler.js'
import { updateKnownWebsiteMetadata } from './settings.js'
import { updateTabState } from './tabStorage.js'

// Reading a website's title and icon takes time, and the tab may show another website by then. Changes that describe the earlier website are dropped.
async function updateTabStateIfShowingWebsite(tabId: number, websiteOrigin: string, changes: Partial<Pick<TabState, 'website' | 'tabIconDetails'>>) {
	await updateTabState(tabId, (previousState) => previousState.website?.websiteOrigin === websiteOrigin ? { ...previousState, ...changes } : previousState)
}

// Iframes can connect before the page they are in, but only that page describes the tab.
export async function recordConnectedFrameAddress(tabId: number, websiteOrigin: string, isTopFrame: boolean) {
	if (!isTopFrame) return
	await updateTabState(tabId, (previousState) => modifyObject(previousState, {
		website: { websiteOrigin, icon: undefined, title: undefined },
		tabIconDetails: { icon: ICON_NOT_ACTIVE, iconReason: 'No active address selected.' },
	}))
}

export async function recordConnectedFrameDetails(tabId: number, website: Website, isTopFrame: boolean) {
	if (isTopFrame) await updateTabStateIfShowingWebsite(tabId, website.websiteOrigin, { website })
}

// Stores the website a tab has loaded. Its address is stored first, so that a slow title or icon lookup for the previous page cannot replace it.
export async function recordLoadedTabWebsite(tabId: number, websiteOrigin: string) {
	await updateTabState(tabId, (previousState) => previousState.website?.websiteOrigin === websiteOrigin
		? previousState
		: modifyObject(previousState, { website: { websiteOrigin, icon: undefined, title: undefined }, tabIconDetails: DEFAULT_TAB_CONNECTION }))
	const website = { websiteOrigin, ...await retrieveWebsiteDetails(tabId, websiteOrigin) }
	await updateKnownWebsiteMetadata(website)
	await updateTabStateIfShowingWebsite(tabId, websiteOrigin, { website, tabIconDetails: DEFAULT_TAB_CONNECTION })
}
