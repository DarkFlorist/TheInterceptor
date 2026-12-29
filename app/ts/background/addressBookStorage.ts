import { DEFAULT_ACTIVE_ADDRESSES } from '../config/defaults.js'
import { type AddressBookEntries, AddressBookEntry, type ChainIdWithUniversal, LegacyErc20TokenEntry, doAddressBookChainIdsMatch } from '../types/addressBookTypes.js'
import { getAddressBookEntriesForChainIdMorePreciseFirst } from '../utils/addressBook.js'
import { isValidErc20Decimals } from '../utils/erc20.js'
import { type StorageWrite, claimStorageKeys, mergeStorageWrites } from '../utils/ownedStorage.js'
import { browserStorageLocalGet, browserStorageLocalSafeParseGet } from '../utils/storageUtils.js'
import { newAddressBookRevisionStorageWrite } from './addressBookRevision.js'
import { runSettingsStorageTransaction } from './settingsStorageTransaction.js'

const storage = claimStorageKeys(['userAddressBookEntries', 'userAddressBookEntriesV2', 'userAddressBookEntriesV3'])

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
		await storage.set({ userAddressBookEntriesV3: repairedEntries })
		return repairedEntries
	}
	console.warn('userAddressBookEntriesV3 was corrupt:')
	console.warn(rawEntries)
	await storage.set({ userAddressBookEntriesV3: DEFAULT_ACTIVE_ADDRESSES })
	return DEFAULT_ACTIVE_ADDRESSES
}
export const getUserAddressBookEntriesForChainId = async (chainId: ChainIdWithUniversal) => (await getUserAddressBookEntries()).filter((entry) => entry.chainId === chainId || (entry.chainId === undefined && chainId === 1n) || entry.chainId === 'AllChains')
export const getUserAddressBookEntriesForChainIdMorePreciseFirst = async (chainId: ChainIdWithUniversal) => getAddressBookEntriesForChainIdMorePreciseFirst(await getUserAddressBookEntries(), chainId)

// A write that changes which entries are stored is one of the following two, so its caller has to say whether stored results need relabelling. Repairs that only bring stored entries into a readable form are not changes in this sense.
export const addressBookEditStorageWrite = (userAddressBookEntriesV3: AddressBookEntries): StorageWrite => mergeStorageWrites(storage.prepare({ userAddressBookEntriesV3 }), newAddressBookRevisionStorageWrite())

// Keeps the revision, because no publication follows a cached on-chain lookup: the simulation that looked the address up already carries the name in its own result. A new revision would make the next startup resume a publication that was never interrupted.
const addressBookLookupCacheStorageWrite = (userAddressBookEntriesV3: AddressBookEntries): StorageWrite => storage.prepare({ userAddressBookEntriesV3 })

export async function updateUserAddressBookEntries(updateFunc: (prevState: AddressBookEntries) => AddressBookEntries) {
	await runSettingsStorageTransaction(async () => ({ writes: [addressBookEditStorageWrite(updateFunc(await getUserAddressBookEntries()))], result: undefined }))
}

// Empty the migration source in the destination commit so a crash before removing the old key cannot replay old labels over subsequent edits.
export async function commitAddressBookMigration(source: 'v1' | 'v2', updateFunc: (prevState: AddressBookEntries) => AddressBookEntries) {
	await runSettingsStorageTransaction(async () => {
		if (source === 'v2') return { writes: [addressBookEditStorageWrite(updateFunc(await getUserAddressBookEntries())), storage.prepare({ userAddressBookEntriesV2: [] })], result: undefined }
		const entries = (await browserStorageLocalGet('userAddressBookEntriesV2')).userAddressBookEntriesV2 ?? DEFAULT_ACTIVE_ADDRESSES
		return { writes: [storage.prepare({ userAddressBookEntries: [], userAddressBookEntriesV2: updateFunc(entries) })], result: undefined }
	})
}

export const removeLegacyAddressBook = async (key: 'userAddressBookEntries' | 'userAddressBookEntriesV2') => await storage.remove(key)

// Stores the entries in a newer format, or nothing when migrate returns undefined. Keeps the revision, because the same entries stay stored.
export async function migrateUserAddressBookEntryFormat(migrate: (rawEntries: unknown) => AddressBookEntries | undefined) {
	await runSettingsStorageTransaction(async () => {
		const { userAddressBookEntriesV3: rawEntries } = await browser.storage.local.get('userAddressBookEntriesV3')
		const migratedEntries = migrate(rawEntries)
		return { writes: migratedEntries === undefined ? [] : [storage.prepare({ userAddressBookEntriesV3: migratedEntries })], result: undefined }
	})
}

export async function addUserAddressBookEntryIfItDoesNotExist(newEntry: AddressBookEntry) {
	await runSettingsStorageTransaction(async () => {
		const entries = await getUserAddressBookEntries()
		const existingEntry = entries.find((entry) => entry.address === newEntry.address && doAddressBookChainIdsMatch(entry.chainId, newEntry.chainId))
		return { writes: existingEntry === undefined ? [addressBookLookupCacheStorageWrite(entries.concat(newEntry))] : [], result: undefined }
	})
}
