import * as funtypes from 'funtypes'
import type { SignerName } from '../types/signerTypes.js'
import { TabState } from '../types/user-interface-types.js'
import { serialize } from '../types/wire-types.js'
import { DEFAULT_TAB_CONNECTION, ICON_ACCESS_DENIED } from '../utils/constants.js'
import { Semaphore } from '../utils/semaphore.js'
import { writeLocalStorage } from '../utils/localStorageWrites.js'
import { claimStorageKeys } from '../utils/ownedStorage.js'
import { type PartialIdsOfOpenedTabs, browserStorageLocalGet } from '../utils/storageUtils.js'
import { createStoredValueRepository } from '../utils/storedValue.js'

const storage = claimStorageKeys(['idsOfOpenedTabs', 'currentTabId', 'signerName'])

// Each tab has a key of its own, so these keys cannot be claimed like the ones above. Only this module writes them.
const getTabStateKey = (tabId: number): `tabState_${ number }` => `tabState_${ tabId }`

type TabStateItems = funtypes.Static<typeof TabStateItems>
const TabStateItems = funtypes.Record(funtypes.String, TabState)
const LEGACY_ACCESS_DENIED_SHIELD_ICON = '../img/head-access-denied-shield.png'

function normalizeLegacyTabStateIcons(items: unknown) {
	if (typeof items !== 'object' || items === null) return items
	return Object.fromEntries(Object.entries(items).map(([key, value]) => {
		if (typeof value !== 'object' || value === null || !('tabIconDetails' in value)) return [key, value]
		const tabIconDetails = value.tabIconDetails
		if (typeof tabIconDetails !== 'object' || tabIconDetails === null || !('icon' in tabIconDetails)) return [key, value]
		if (tabIconDetails.icon !== LEGACY_ACCESS_DENIED_SHIELD_ICON) return [key, value]
		return [key, { ...value, tabIconDetails: { ...tabIconDetails, icon: ICON_ACCESS_DENIED } }]
	}))
}

export const parseTabStateItems = (items: unknown) => TabStateItems.parse(normalizeLegacyTabStateIcons(items))

async function getTabStateFromStorage(tabId: number) {
	return parseTabStateItems(await browser.storage.local.get(getTabStateKey(tabId)))?.[getTabStateKey(tabId)] ?? undefined
}
async function setTabStateToStorage(tabId: number, tabState: TabState) {
	await writeLocalStorage({ [getTabStateKey(tabId)]: serialize(TabState, tabState) })
}
export const removeTabState = async (tabId: number) => await browser.storage.local.remove(getTabStateKey(tabId))

const defaultSignerNameRepository = createStoredValueRepository<SignerName>({
	read: async () => (await browserStorageLocalGet('signerName')).signerName,
	write: async (signerName) => { await storage.set({ signerName }) },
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

export const saveCurrentTabId = async (tabId: number) => storage.set({ currentTabId: tabId })
export const getCurrentTabId = async () => (await browserStorageLocalGet('currentTabId'))?.currentTabId ?? undefined

const idsOfOpenedTabsRepository = createStoredValueRepository({
	read: async () => (await browserStorageLocalGet('idsOfOpenedTabs')).idsOfOpenedTabs,
	write: async (idsOfOpenedTabs) => { await storage.set({ idsOfOpenedTabs }) },
	getDefault: () => ({ settingsView: undefined, addressBook: undefined, websiteAccess: undefined, simulationStack: undefined }),
})

export const getIdsOfOpenedTabs = idsOfOpenedTabsRepository.get
export const setIdsOfOpenedTabs = async (ids: PartialIdsOfOpenedTabs) => { await idsOfOpenedTabsRepository.update((previous) => ({ ...previous, ...ids })) }
